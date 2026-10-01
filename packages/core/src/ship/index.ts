// Ship: verify, compare against bases, assign versions, three-way merge on
// collision, create new versions of dependents, and write one commit.
// So far it ships new blocks only: an unchanged block is skipped, and a
// changed one stops the ship as not implemented yet (no merge, no cascade).
// Spec S1-S7, section 6 (Ship, Ship to scratch).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { runIsolated } from '../build/index.ts'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, readJson, writeJson } from '../files.ts'
import { commitPaths, unstagePaths } from '../git/index.ts'
import {
  type BlockRef,
  type Bump,
  bumpVersion,
  FIRST_BASE,
  formatBlockRef,
  packageName,
} from '../identity/index.ts'
import {
  type BlockManifest,
  copyBlockFiles,
  declaredDeps,
  findLibrary,
  type Library,
  parseBlockManifest,
  sameBlockFiles,
} from '../library/index.ts'
import type { PipelineEvent } from '../pipeline/index.ts'
import {
  planPublish,
  type PublishEvent,
  type PublishPlan,
  type Registry,
  runPublish,
} from '../publish/index.ts'
import {
  pushUniverse,
  type SyncEvent,
  syncUniverse,
  type Universe,
} from '../universe/index.ts'
import {
  listWorkspaceBlocks,
  recordBases,
  type Workspace,
  type WorkspaceBlock,
} from '../workspace/index.ts'

export interface PlannedBlock {
  // library.block
  readonly key: string
  // @scope/library.block@version
  readonly label: string
  readonly library: Library
  readonly block: string
  // The block's directory in the workspace.
  readonly source: string
  readonly version: string
  readonly envId: string
  readonly kind: string
  // What the version directory's package.json will say (spec S6).
  readonly manifest: BlockManifest
  // The version directory it becomes, <library>/<block>/<version>/.
  readonly target: string
}

export interface ShipPlan {
  readonly bump: Bump
  readonly items: readonly PlannedBlock[]
  // Keys of blocks that match their base, so there is nothing to ship.
  readonly unchanged: readonly string[]
}

// The workspace blocks a ship covers: the named blocks and every block of
// the named libraries, or all of them when nothing is named.
export function selectBlocks(
  blocks: readonly WorkspaceBlock[],
  select: readonly BlockRef[] = [],
): WorkspaceBlock[] {
  if (select.length === 0) return [...blocks]
  const chosen = new Set<WorkspaceBlock>()
  for (const ref of select) {
    if (ref.type === 'block' && ref.version) {
      throw new AshError(
        `"${formatBlockRef(ref)}": ship assigns versions, so leave off @${ref.version}`,
      )
    }
    const matches = blocks.filter((b) =>
      ref.type === 'library'
        ? b.library === ref.library
        : b.library === ref.library && b.block === ref.block,
    )
    if (matches.length === 0) {
      throw new AshError(
        ref.type === 'library'
          ? `this workspace has no blocks from library ${ref.library}`
          : `${formatBlockRef(ref)} is not in this workspace. Start it with \`ash create\`.`,
      )
    }
    for (const b of matches) chosen.add(b)
  }
  return blocks.filter((b) => chosen.has(b))
}

export interface PlanShipOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  // Where the isolated build installs universe pins from (spec S7).
  readonly registry: Registry
  readonly bump: Bump
  readonly select?: readonly BlockRef[]
}

// Works out what to ship without building anything. Fails before anything is
// built on a changed block (not implemented yet), a new block the universe
// already has, an env or kind this ash doesn't know, and a pin the isolated
// build could not install.
export async function planShip(opts: PlanShipOptions): Promise<ShipPlan> {
  const { workspace, universe } = opts
  const blocks = selectBlocks(await listWorkspaceBlocks(workspace), opts.select)
  const items: PlannedBlock[] = []
  const unchanged: string[] = []
  for (const b of blocks) {
    const base = workspace.config.bases[b.key]
    if (base === undefined) {
      items.push(await planNewBlock(b, opts))
      continue
    }
    const baseDir = join(universe.root, b.library, b.block, base)
    if (!(await exists(baseDir))) {
      throw new AshError(
        `${b.key}'s base ${base} is not in the universe at ${baseDir}`,
      )
    }
    if (!(await sameBlockFiles(b.dir, baseDir))) {
      throw new AshError(
        `${b.key} changed since its base ${base}. Shipping a change to an existing block is not implemented yet.`,
      )
    }
    unchanged.push(b.key)
  }
  await checkPins(items, opts)
  return { bump: opts.bump, items, unchanged }
}

async function planNewBlock(
  b: WorkspaceBlock,
  opts: PlanShipOptions,
): Promise<PlannedBlock> {
  const { universe } = opts
  const library = await findLibrary(universe, b.library)
  const shipped = join(library.dir, b.block)
  if (await exists(shipped)) {
    throw new AshError(
      `${b.key} is new in this workspace, but the universe already has it at ${shipped}. Merging with it is not implemented yet.`,
    )
  }
  const file = join(b.dir, 'package.json')
  if (!(await exists(file))) throw new AshError(`${b.dir} has no package.json`)
  const name = packageName(universe.config.scope, b.library, b.block)
  const source = parseBlockManifest(await readJson(file), file, { name })
  const { kind, env } = source.ashlar
  const envId = resolveEnv({
    block: env,
    library: library.config.env,
    universe: universe.config.env,
  })
  findKind(findEnv(opts.envs, envId), kind)
  const version = bumpVersion(FIRST_BASE, opts.bump)
  // Name and version first, as npm writes them. Any builtWith in the
  // workspace is replaced by the env this version really resolved to (E3).
  const { name: _name, version: _version, ashlar, ...rest } = source
  const { builtWith: _builtWith, ...settings } = ashlar
  const manifest: BlockManifest = {
    name,
    version,
    ...rest,
    ashlar: { ...settings, builtWith: envId },
  }
  return {
    key: b.key,
    label: `${name}@${version}`,
    library,
    block: b.block,
    source: b.dir,
    version,
    envId,
    kind,
    manifest,
    target: join(shipped, version),
  }
}

// Spec S7. The isolated build installs universe pins from the registry, so
// each must be in the universe and already published. A pin on a block that
// is new in this same ship can't be either yet.
async function checkPins(
  items: readonly PlannedBlock[],
  opts: PlanShipOptions,
): Promise<void> {
  const { universe, registry } = opts
  const prefix = `${universe.config.scope}/`
  const shipping = new Set(items.map((i) => i.key))
  for (const item of items) {
    for (const [name, spec] of declaredDeps(item.manifest)) {
      if (!name.startsWith(prefix)) continue
      const key = name.slice(prefix.length)
      if (shipping.has(key)) {
        throw new AshError(
          `${item.key} pins ${name}, which is new in this ship. Ship ${key} first, then pin the version it gets.`,
        )
      }
      const [library, block] = key.split('.')
      if (!(await exists(join(universe.root, library!, block!, spec)))) {
        throw new AshError(
          `${item.key} pins ${name}@${spec}, which is not in the universe`,
        )
      }
      if (!(await registry.info(name)).versions.has(spec)) {
        throw new AshError(
          `${item.key} pins ${name}@${spec}, which ${registry.url} does not have yet. Run \`ash publish\` first.`,
        )
      }
    }
  }
}

export type RunShipEvent =
  | { readonly type: 'verify-start'; readonly item: PlannedBlock }
  | PipelineEvent
  | { readonly type: 'committed'; readonly commit: string }

export interface RunShipOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  readonly onEvent: (event: RunShipEvent) => void
}

// Ships a plan in three phases. First, each block is snapshotted and the
// snapshot is built and tested in isolation (spec B3, S6); any failure writes
// nothing. Then the snapshots become version directories in one commit (S1,
// S2); a failed commit leaves nothing behind. Last, the workspace records the
// new bases and gets each final package.json back, so an unchanged block
// matches its base exactly (W6).
export async function runShip(
  plan: ShipPlan,
  opts: RunShipOptions,
): Promise<{ readonly commit: string; readonly workspace: Workspace }> {
  const { universe, exec } = opts
  const staging = await mkdtemp(join(tmpdir(), 'ashlar-ship-'))
  let commit: string
  try {
    for (const item of plan.items) {
      const dir = join(staging, item.key)
      await copyBlockFiles(item.source, dir)
      await writeJson(join(dir, 'package.json'), item.manifest)
      opts.onEvent({ type: 'verify-start', item })
      const kind = findKind(findEnv(opts.envs, item.envId), item.kind)
      await runIsolated([...kind.build, ...kind.test], {
        block: {
          library: item.library,
          block: item.block,
          version: item.version,
          dir,
          manifest: item.manifest,
        },
        envId: item.envId,
        registries: universe.config.registries,
        exec,
        onEvent: opts.onEvent,
      })
    }

    // New blocks only, so each <library>/<block>/ is new and is what gets
    // committed, or removed again.
    const blockDirs = plan.items.map((item) => dirname(item.target))
    const paths = blockDirs.map((dir) => relative(universe.root, dir))
    try {
      for (const item of plan.items) {
        await copyBlockFiles(join(staging, item.key), item.target)
      }
      commit = await commitPaths(
        exec,
        universe.root,
        commitMessage(plan.items),
        paths,
      )
    } catch (error) {
      for (const dir of blockDirs) {
        await rm(dir, { recursive: true, force: true })
      }
      await unstagePaths(exec, universe.root, paths)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  opts.onEvent({ type: 'committed', commit })

  for (const item of plan.items) {
    await writeJson(join(item.source, 'package.json'), item.manifest)
  }
  const workspace = await recordBases(
    opts.workspace,
    Object.fromEntries(plan.items.map((item) => [item.key, item.version])),
  )
  return { commit, workspace }
}

function commitMessage(items: readonly PlannedBlock[]): string {
  if (items.length === 1) return `Ship ${items[0]!.label}`
  const list = items.map((item) => `- ${item.label}`).join('\n')
  return `Ship ${items.length} blocks\n\n${list}`
}

export type ShipEvent =
  | RunShipEvent
  | SyncEvent
  | { readonly type: 'publish-planned'; readonly plan: PublishPlan }
  | PublishEvent

export interface ShipOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  readonly bump: Bump
  readonly select?: readonly BlockRef[]
  // The universe's registry, asked for once the universe is up to date,
  // since the pull may have changed its config.
  readonly registryFor: (universe: Universe) => Registry
  readonly onEvent: (event: ShipEvent) => void
}

export interface ShipResult {
  readonly plan: ShipPlan
  // As it was after the pull.
  readonly universe: Universe
  readonly commit?: string
  // How many versions on-ship publish pushed; undefined when nothing
  // shipped or the publish mode is manual.
  readonly published?: number
}

// Spec section 6 (Ship). Brings the universe up to date (step 0, V8),
// plans, verifies and commits (steps 2 to 7), pushes, and then, when the
// publish mode is on-ship, runs the whole publish routine (step 8, P2, P3).
// Once the commit exists, a failed push or publish says what it leaves
// behind and how to finish.
export async function ship(opts: ShipOptions): Promise<ShipResult> {
  const { exec, onEvent } = opts
  const chosen = selectBlocks(
    await listWorkspaceBlocks(opts.workspace),
    opts.select,
  )
  const { universe, upstream } = await syncUniverse(opts.universe, {
    exec,
    paths: [...new Set(chosen.map((b) => b.library))],
    onEvent,
  })
  const registry = opts.registryFor(universe)
  const plan = await planShip({ ...opts, universe, registry })
  if (plan.items.length === 0) return { plan, universe }

  const { commit } = await runShip(plan, { ...opts, universe })
  const shipped = `shipped as commit ${commit.slice(0, 7)}`
  try {
    await pushUniverse(universe, { exec, upstream, onEvent })
  } catch (error) {
    throw new AshError(
      `${shipped}, but ${reason(error)}\nNothing was published. Bring the universe at ${universe.root} up to date (git pull --rebase, then git push), then run \`ash publish\`.`,
      { cause: error },
    )
  }
  if (universe.config.publish !== 'on-ship') return { plan, universe, commit }

  try {
    const published = await planPublish({ universe, registry, envs: opts.envs })
    onEvent({ type: 'publish-planned', plan: published })
    await runPublish(published, { universe, envs: opts.envs, exec, onEvent })
    return { plan, universe, commit, published: published.items.length }
  } catch (error) {
    throw new AshError(
      `${shipped}, but publishing failed: ${reason(error)}\nFix that and run \`ash publish\`; it picks up where it stopped.`,
      { cause: error },
    )
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
