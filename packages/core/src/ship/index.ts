// Ship: verify, compare against bases, assign versions, three-way merge on
// collision, create new versions of dependents, and write one commit.
// So far it ships new blocks and changes made on a block's newest version:
// an unchanged block is skipped, and a change that needs a merge, or that
// other blocks would cascade from, stops the ship as not implemented yet.
// Spec S1-S7, section 6 (Ship, Ship to scratch).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { runIsolated } from '../build/index.ts'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, readJson, writeJson } from '../files.ts'
import { commitPaths, unstagePaths } from '../git/index.ts'
import {
  cascadeOf,
  type Graph,
  loadGraph,
  newestVersion,
} from '../graph/index.ts'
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
  versionLabel,
} from '../library/index.ts'
import { conflictsLeft } from '../merge/index.ts'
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
  recordMerging,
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
  // The version it changes; undefined for a new block (W6).
  readonly base?: string
  // What the ship adds to the universe, and removes again if the commit
  // fails: a new block's whole directory, or a changed block's new version.
  readonly created: string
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
// built on a change that needs a merge or a cascade (not implemented yet), a
// new block the universe already has, an env or kind this ash doesn't know,
// and a pin the isolated build could not install.
export async function planShip(opts: PlanShipOptions): Promise<ShipPlan> {
  const { workspace, universe } = opts
  const blocks = selectBlocks(await listWorkspaceBlocks(workspace), opts.select)
  const items: PlannedBlock[] = []
  const unchanged: string[] = []
  // Read only once a block has changed, since only a change replaces a
  // version that others may pin.
  let graph: Graph | undefined
  for (const b of blocks) {
    const merging = workspace.config.merging[b.key]
    if (merging) {
      const left = await conflictsLeft(b.dir, { key: b.key, ...merging })
      if (left.length > 0) {
        throw new AshError(
          `${b.key} still has conflicts from merging onto ${merging.onto}, in ${left.join(', ')}. Resolve them, then ship.`,
        )
      }
    }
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
    if (await sameBlockFiles(b.dir, baseDir)) {
      unchanged.push(b.key)
      continue
    }
    graph ??= await loadGraph(universe)
    items.push(await planChangedBlock(b, base, graph, opts))
  }
  if (graph) checkDependents(items, graph)
  await checkPins(items, opts)
  return { bump: opts.bump, items, unchanged }
}

async function planNewBlock(
  b: WorkspaceBlock,
  opts: PlanShipOptions,
): Promise<PlannedBlock> {
  const library = await findLibrary(opts.universe, b.library)
  const shipped = join(library.dir, b.block)
  if (await exists(shipped)) {
    throw new AshError(
      `${b.key} is new in this workspace, but the universe already has it at ${shipped}. Rename this one, or \`ash add ${b.key}\` in another workspace to change that one.`,
    )
  }
  const version = bumpVersion(FIRST_BASE, opts.bump)
  return planBlock(b, library, version, shipped, opts)
}

// Spec S4, S5. A change made on the block's newest version ships as a bump
// from it. A change made on an older one has to merge onto the newest first.
async function planChangedBlock(
  b: WorkspaceBlock,
  base: string,
  graph: Graph,
  opts: PlanShipOptions,
): Promise<PlannedBlock> {
  const newest = newestVersion(graph, b.key)
  if (!newest) {
    throw new AshError(
      `${b.key} has only prereleases, so a change to it can't ship yet`,
    )
  }
  if (newest.version !== base) {
    throw new AshError(
      `${b.key} changed since its base ${base}, but the universe has ${newest.version} now. Merging a change onto a newer version is not implemented yet.`,
    )
  }
  const library = await findLibrary(opts.universe, b.library)
  const version = bumpVersion(base, opts.bump)
  const target = join(library.dir, b.block, version)
  if (await exists(target)) {
    throw new AshError(`${b.key} already has ${version}, at ${target}`)
  }
  return { ...(await planBlock(b, library, version, target, opts)), base }
}

// The version a workspace block becomes, and what its version directory's
// package.json says (S6).
async function planBlock(
  b: WorkspaceBlock,
  library: Library,
  version: string,
  created: string,
  opts: PlanShipOptions,
): Promise<PlannedBlock> {
  const { universe } = opts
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
    target: join(library.dir, b.block, version),
    created,
  }
}

// Spec S2, S3. A new version of a block replaces it for every block whose
// newest version pins it, and those need new versions too. Until ship makes
// them, a change other blocks pin stops the ship rather than leaving them
// behind on the version it replaces.
function checkDependents(items: readonly PlannedBlock[], graph: Graph): void {
  const changed = items.filter((item) => item.base !== undefined)
  const { cascaded } = cascadeOf(
    graph,
    changed.map((item) => `${item.manifest.name}@${item.base}`),
  )
  if (cascaded.length === 0) return
  const pinned = changed.map((item) => `${item.key}@${item.base}`).join(', ')
  throw new AshError(
    `${pinned} would need new versions of the blocks that depend on it: ${cascaded.map(versionLabel).join(', ')}. Shipping a change other blocks depend on is not implemented yet.`,
  )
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
  const shipping = new Map(items.map((i) => [i.key, i]))
  for (const item of items) {
    for (const [name, spec] of declaredDeps(item.manifest)) {
      if (!name.startsWith(prefix)) continue
      const key = name.slice(prefix.length)
      const other = shipping.get(key)
      if (other && other.base === undefined) {
        throw new AshError(
          `${item.key} pins ${name}, which is new in this ship. Ship ${key} first, then pin the version it gets.`,
        )
      }
      if (other && other.base === spec) {
        throw new AshError(
          `${item.key} pins ${name}@${spec}, which this ship replaces with ${other.version}. Moving a pin between blocks in one ship is not implemented yet.`,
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

// Ships a plan in two phases. First, each block is snapshotted and the
// snapshot is built and tested in isolation (spec B3, S6); any failure writes
// nothing. Then the snapshots become version directories in one commit (S1,
// S2); a failed commit leaves nothing behind. The workspace is left as it is
// until the commit is pushed (recordShipped).
export async function runShip(
  plan: ShipPlan,
  opts: RunShipOptions,
): Promise<{ readonly commit: string }> {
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

    // Only what this ship creates is committed, or removed again: never an
    // older version of a changed block.
    const paths = plan.items.map((item) =>
      relative(universe.root, item.created),
    )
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
      for (const item of plan.items) {
        await rm(item.created, { recursive: true, force: true })
      }
      await unstagePaths(exec, universe.root, paths)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  opts.onEvent({ type: 'committed', commit })
  return { commit }
}

// Spec S6, W6. Once the ship's commit is in the universe's upstream, each
// shipped block's workspace copy gets the package.json its version has, so it
// matches its base exactly, and the workspace records that base. Not before:
// a rejected push is redone by dropping the commit and shipping again, and a
// base recorded for a version that was never pushed would make that ship
// merge from the wrong place.
export async function recordShipped(
  plan: ShipPlan,
  workspace: Workspace,
): Promise<Workspace> {
  for (const item of plan.items) {
    await writeJson(join(item.source, 'package.json'), item.manifest)
  }
  const resolved = plan.items.filter(
    (item) => workspace.config.merging[item.key],
  )
  const recorded = await recordBases(
    workspace,
    Object.fromEntries(plan.items.map((item) => [item.key, item.version])),
  )
  return resolved.length === 0
    ? recorded
    : recordMerging(
        recorded,
        Object.fromEntries(resolved.map((item) => [item.key, undefined])),
      )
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
      `${shipped}, but ${reason(error)}\nNothing was published, and the workspace is as it was. Drop the commit (git reset --keep HEAD~1 in ${universe.root}) and rerun \`ash ship\`, which ships on top of whatever was pushed first.`,
      { cause: error },
    )
  }
  await recordShipped(plan, opts.workspace)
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
