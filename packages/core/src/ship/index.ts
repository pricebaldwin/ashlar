// Ship: verify, compare against bases, assign versions, three-way merge on
// collision, create new versions of dependents, and write one commit.
// So far it ships new blocks only: an unchanged block is skipped, and a
// changed one stops the ship as not implemented yet (no merge, no cascade).
// Spec S1-S7, section 6 (Ship, Ship to scratch).

import { join } from 'node:path'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import { exists, readJson } from '../files.ts'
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
  declaredDeps,
  findLibrary,
  type Library,
  parseBlockManifest,
  sameBlockFiles,
} from '../library/index.ts'
import type { Registry } from '../publish/index.ts'
import type { Universe } from '../universe/index.ts'
import {
  listWorkspaceBlocks,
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
