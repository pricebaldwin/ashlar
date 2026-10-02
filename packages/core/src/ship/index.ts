// Ship: verify, compare against bases, assign versions, three-way merge on
// collision, create new versions of dependents, and write one commit.
// An unchanged block is skipped.
// Spec S1-S7, section 6 (Ship, Ship to scratch).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { runIsolated } from '../build/index.ts'
import {
  type Env,
  envForVersion,
  findEnv,
  findKind,
  resolveEnv,
} from '../env/index.ts'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, readJson, writeJson } from '../files.ts'
import { kindPinProblem } from '../deps/index.ts'
import { commitPaths, unstagePaths } from '../git/index.ts'
import {
  cascadeOf,
  type Graph,
  loadGraph,
  newestVersion,
  pinsOf,
  versionKey,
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
  listLibraries,
  parseBlockManifest,
  sameBlockFiles,
  versionLabel,
} from '../library/index.ts'
import {
  conflictsLeft,
  mergeBlock,
  type MergeResult,
  sameAsBlock,
  writeMerge,
} from '../merge/index.ts'
import type { PipelineEvent } from '../pipeline/index.ts'
import {
  planPublish,
  type PublishEvent,
  type PublishPlan,
  publishOrder,
  type Registry,
  runPublish,
} from '../publish/index.ts'
import {
  createStage,
  packTask,
  removeStage,
  serveStage,
} from '../stage/index.ts'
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
  takeMerge,
  type Workspace,
  type WorkspaceBlock,
  type WorkspaceMerge,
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
  // When the change was made on an older version than the block's newest,
  // the newest it was merged onto, and the merge: what the new version is
  // made of, and what the workspace gets back once it ships (S5).
  readonly merged?: { readonly onto: string; readonly result: MergeResult }
  // The env the replaced version was built with, when it is not envId: the
  // block moves to another env (E3).
  readonly envFrom?: string
  // Set for a version the cascade makes (S3), from the block's newest
  // version: its workspace copy when that matches the newest version and so
  // follows it, or the base a workspace copy that stays behind is on.
  readonly cascade?: { readonly follows?: string; readonly behind?: string }
  // Pins moved to versions this ship makes, as name@version (S3).
  readonly moved?: readonly string[]
  // What the ship adds to the universe, and removes again if the commit
  // fails: a new block's whole directory, or a changed block's new version.
  readonly created: string
}

// The version a changed block's new version replaces as its newest (S3).
export function replacedVersion(item: PlannedBlock): string | undefined {
  return item.merged?.onto ?? item.base
}

export interface ShipPlan {
  readonly bump: Bump
  readonly items: readonly PlannedBlock[]
  // Keys of blocks that match their base, so there is nothing to ship.
  readonly unchanged: readonly string[]
  // Unchanged blocks whose base is older than their block's newest version,
  // which `ash update` would move them to.
  readonly behind: readonly {
    readonly key: string
    readonly base: string
    readonly newest: string
  }[]
  // Changes that, merged onto their block's newest version, come out as it:
  // nothing to ship, and the workspace takes that version.
  readonly caughtUp: readonly WorkspaceMerge[]
  // Changes whose merge onto the newest version conflicts. Nothing ships
  // while there are any; ship writes them into the workspace to resolve.
  readonly conflicts: readonly WorkspaceMerge[]
  // Blocks whose newest version pins an older version of a block this ship
  // changes, so the cascade leaves them be (S3), with those pins.
  readonly stayPut: readonly {
    readonly label: string
    readonly pins: readonly string[]
  }[]
}

// The workspace blocks a command covers: the named blocks and every block of
// the named libraries, or all of them when nothing is named. A version is
// refused, saying why it doesn't apply.
export function selectBlocks(
  blocks: readonly WorkspaceBlock[],
  select: readonly BlockRef[] = [],
  noVersion = 'ship assigns versions',
): WorkspaceBlock[] {
  if (select.length === 0) return [...blocks]
  const chosen = new Set<WorkspaceBlock>()
  for (const ref of select) {
    if (ref.type === 'block' && ref.version) {
      throw new AshError(
        `"${formatBlockRef(ref)}": ${noVersion}, so leave off @${ref.version}`,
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
  // Runs git merge-file for changes made on an older version (S5).
  readonly exec: Exec
}

// Works out what to ship, merging changes made on older versions onto the
// newest in memory, without building anything or writing the workspace. A
// conflicting merge comes back in `conflicts`, for ship to write into the
// workspace, and the rest of the plan is left out. Fails before anything is
// built on a change that needs a cascade (not implemented yet), a new block
// the universe already has, an env or kind this ash doesn't know, and a pin
// the isolated build could not install.
export async function planShip(opts: PlanShipOptions): Promise<ShipPlan> {
  const { workspace, universe } = opts
  const all = await listWorkspaceBlocks(workspace)
  const blocks = selectBlocks(all, opts.select)
  const items: PlannedBlock[] = []
  const unchanged: string[] = []
  const behind: { key: string; base: string; newest: string }[] = []
  const caughtUp: WorkspaceMerge[] = []
  const conflicts: WorkspaceMerge[] = []
  // Read once a block with a base comes up: only those can be behind, or
  // replace a version that others pin.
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
    graph ??= await loadGraph(universe)
    if (await sameBlockFiles(b.dir, baseDir)) {
      unchanged.push(b.key)
      const newest = newestVersion(graph, b.key)?.version
      if (newest && newest !== base) behind.push({ key: b.key, base, newest })
      continue
    }
    const planned = await planChangedBlock(b, base, baseDir, graph, opts)
    if ('result' in planned) {
      ;(planned.result.conflicts.length > 0 ? conflicts : caughtUp).push(
        planned,
      )
    } else {
      items.push(planned)
    }
  }
  const plan = {
    bump: opts.bump,
    items,
    unchanged,
    behind,
    caughtUp,
    conflicts,
    stayPut: [],
  }
  if (conflicts.length > 0) return { ...plan, items: [] }
  if (!graph) {
    await checkPins(items, opts)
    return { ...plan, items: shipOrder(items) }
  }
  const cascade = await planCascade(items, graph, all, opts)
  const changeset = movePins([...items, ...cascade.items])
  await checkPins(changeset, opts)
  return { ...plan, items: shipOrder(changeset), stayPut: cascade.stayPut }
}

// Spec S3, E4. A new version of a block replaces it for every block whose
// newest version pins it, transitively and across libraries: each gets a
// patch from its newest version, keeping the env that version was built
// with, so shipping one block never moves another to a new env. A workspace
// copy of such a block follows it only when it is that newest version,
// unchanged; any other copy is left behind for `ash update`.
async function planCascade(
  items: readonly PlannedBlock[],
  graph: Graph,
  workspaceBlocks: readonly WorkspaceBlock[],
  opts: PlanShipOptions,
): Promise<{
  readonly items: PlannedBlock[]
  readonly stayPut: ShipPlan['stayPut']
}> {
  const { workspace, universe } = opts
  const replaced = items.flatMap((item) => {
    const version = replacedVersion(item)
    return version === undefined ? [] : [`${item.manifest.name}@${version}`]
  })
  const { cascaded, stayPut } = cascadeOf(graph, replaced)
  const planned: PlannedBlock[] = []
  for (const from of cascaded) {
    const key = versionKey(from)
    const version = bumpVersion(from.version, 'patch')
    const target = join(from.library.dir, from.block, version)
    if (await exists(target)) {
      throw new AshError(`${key} already has ${version}, at ${target}`)
    }
    const envId = envForVersion(from, universe.config)
    const { kind, builtWith: _builtWith, ...settings } = from.manifest.ashlar
    findKind(findEnv(opts.envs, envId), kind)
    const copy = workspaceBlocks.find((b) => b.key === key)
    const base = workspace.config.bases[key]
    const follows =
      copy &&
      base === from.version &&
      !workspace.config.merging[key] &&
      (await sameBlockFiles(copy.dir, from.dir))
    planned.push({
      key,
      label: `${from.manifest.name}@${version}`,
      library: from.library,
      block: from.block,
      source: from.dir,
      version,
      envId,
      kind,
      manifest: {
        ...from.manifest,
        version,
        ashlar: { kind, ...settings, builtWith: envId },
      },
      target,
      base: from.version,
      created: target,
      cascade: follows ? { follows: copy.dir } : copy ? { behind: base } : {},
    })
  }
  const moving = new Set([
    ...items.map((item) => item.key),
    ...cascaded.map(versionKey),
  ])
  return {
    items: planned,
    stayPut: stayPut.map((v) => ({
      label: versionLabel(v),
      pins: pinsOf(graph.scope, v.manifest)
        .filter((pin) => pin.key !== undefined && moving.has(pin.key))
        .map((pin) => `${pin.name}@${pin.spec}`),
    })),
  }
}

// Spec S3. In every version the ship makes, a pin on a version it replaces
// moves to the version replacing it: a dependent the cascade made, and a
// block changed in the workspace too, so a block that is both ships once.
function movePins(items: readonly PlannedBlock[]): PlannedBlock[] {
  const replacement = new Map<string, string>()
  for (const item of items) {
    const version = replacedVersion(item)
    if (version !== undefined) {
      replacement.set(`${item.manifest.name}@${version}`, item.version)
    }
  }
  return items.map((item) => {
    const moved: string[] = []
    const manifest: Record<string, unknown> = { ...item.manifest }
    for (const field of DEPENDENCY_FIELDS) {
      const deps = item.manifest[field]
      if (!deps) continue
      const next = Object.fromEntries(
        Object.entries(deps).map(([name, spec]) => {
          const to = replacement.get(`${name}@${spec}`)
          if (to === undefined) return [name, spec]
          moved.push(`${name}@${to}`)
          return [name, to]
        }),
      )
      manifest[field] = next
    }
    return moved.length === 0
      ? item
      : {
          ...item,
          manifest: manifest as BlockManifest,
          moved: [...new Set(moved)],
        }
  })
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'peerDependencies',
  'devDependencies',
] as const

// Dependencies first, the order publish pushes in (P6): a block that pins
// another in the ship is verified after it, so it can install that build
// (S7). Otherwise by name, as the workspace lists them. A cycle fails.
function shipOrder(items: readonly PlannedBlock[]): PlannedBlock[] {
  const byLabel = new Map(items.map((item) => [item.label, item]))
  const versions = items.map((item) => ({
    library: item.library,
    block: item.block,
    version: item.version,
    dir: item.target,
    manifest: item.manifest,
  }))
  return publishOrder(versions).map((v) => byLabel.get(versionLabel(v))!)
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
  const file = join(b.dir, 'package.json')
  if (!(await exists(file))) throw new AshError(`${b.dir} has no package.json`)
  return planBlock(
    b,
    library,
    version,
    shipped,
    await readJson(file),
    file,
    opts,
  )
}

// Spec S4, S5. A change ships as a bump from the block's newest version. One
// made on an older version is merged onto the newest first: a conflict, or a
// merge that comes out as the newest, is handed back instead of planned.
async function planChangedBlock(
  b: WorkspaceBlock,
  base: string,
  baseDir: string,
  graph: Graph,
  opts: PlanShipOptions,
): Promise<PlannedBlock | WorkspaceMerge> {
  const newest = newestVersion(graph, b.key)
  if (!newest) {
    throw new AshError(
      `${b.key} has only prereleases, so a change to it can't ship yet`,
    )
  }
  const library = await findLibrary(opts.universe, b.library)
  const file = join(b.dir, 'package.json')
  let manifest: unknown
  let merged: PlannedBlock['merged']
  if (newest.version === base) {
    if (!(await exists(file))) {
      throw new AshError(`${b.dir} has no package.json`)
    }
    manifest = await readJson(file)
  } else {
    const result = await mergeBlock({
      key: b.key,
      base: { dir: baseDir, version: base },
      ours: b.dir,
      theirs: { dir: newest.dir, version: newest.version },
      exec: opts.exec,
    })
    const merge = { key: b.key, dir: b.dir, from: base, onto: newest.version }
    if (
      result.conflicts.length > 0 ||
      (await sameAsBlock(result, newest.dir))
    ) {
      return { ...merge, result }
    }
    const bytes = result.files.get('package.json')
    if (!bytes) throw new AshError(`${b.key}'s merge has no package.json`)
    try {
      manifest = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new AshError(`${b.key}'s merged package.json is not JSON`)
    }
    merged = { onto: newest.version, result }
  }
  const version = bumpVersion(newest.version, opts.bump)
  const target = join(library.dir, b.block, version)
  if (await exists(target)) {
    throw new AshError(`${b.key} already has ${version}, at ${target}`)
  }
  const item = await planBlock(
    b,
    library,
    version,
    target,
    manifest,
    file,
    opts,
  )
  const envFrom = envForVersion(newest, opts.universe.config)
  return {
    ...item,
    base,
    ...(merged && { merged }),
    ...(envFrom !== item.envId && { envFrom }),
  }
}

// The version a workspace block becomes, and what its version directory's
// package.json says (S6), from the block's manifest as `raw`.
async function planBlock(
  b: WorkspaceBlock,
  library: Library,
  version: string,
  created: string,
  raw: unknown,
  file: string,
  opts: PlanShipOptions,
): Promise<PlannedBlock> {
  const { universe } = opts
  const name = packageName(universe.config.scope, b.library, b.block)
  const source = parseBlockManifest(raw, file, { name })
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

// Spec S7. The isolated build installs universe pins from the registry, so
// each must be in the universe and already published, unless it is the
// version another block in this ship gets: that one installs from the build
// the ship verified first (open question 19). And a block's kind must allow
// the kind of each block it pins at runtime (open question 13); its
// devDependencies never reach a consumer, so they are not held to that.
async function checkPins(
  items: readonly PlannedBlock[],
  opts: PlanShipOptions,
): Promise<void> {
  const { universe, registry } = opts
  const { scope } = universe.config
  const shipping = new Map(items.map((i) => [i.key, i]))
  for (const item of items) {
    // A cascaded version only follows the pins its predecessor had, so, as
    // with its env (E4), it is not held to rules made since.
    const env = item.cascade ? undefined : findEnv(opts.envs, item.envId)
    for (const pin of pinsOf(scope, item.manifest)) {
      if (pin.key === undefined) continue
      const { name, spec, key } = pin
      const label = `${name}@${spec}`
      const checkKind = (pinnedKind: string) => {
        if (!env || pin.field === 'devDependencies') return
        const problem = kindPinProblem({
          key: item.key,
          env,
          kind: item.kind,
          pin: label,
          pinnedKind,
        })
        if (problem) throw new AshError(problem)
      }
      const other = shipping.get(key)
      if (other?.version === spec) {
        checkKind(other.kind)
        continue
      }
      if (other && other.base === undefined) {
        throw new AshError(
          `${item.key} pins ${label}, but ${key} is new in this ship and gets ${other.version}. Pin that version.`,
        )
      }
      const [library, block] = key.split('.')
      const dir = join(universe.root, library!, block!, spec)
      if (!(await exists(dir))) {
        throw new AshError(
          `${item.key} pins ${label}, which is not in the universe`,
        )
      }
      const file = join(dir, 'package.json')
      checkKind(
        parseBlockManifest(await readJson(file), file, { name, version: spec })
          .ashlar.kind,
      )
      if (!(await registry.info(name)).versions.has(spec)) {
        throw new AshError(
          `${item.key} pins ${label}, which ${registry.url} does not have yet. Run \`ash publish\` first.`,
        )
      }
    }
  }
}

export type VerifyEvent =
  { readonly type: 'verify-start'; readonly item: PlannedBlock } | PipelineEvent

export type RunShipEvent =
  VerifyEvent | { readonly type: 'committed'; readonly commit: string }

export interface VerifyOptions {
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  // The universe's registry, which a block pinning another in the plan
  // installs the rest of the scope from (S7).
  readonly registry: Registry
  // Build only, or build and then test, as ship does (B3).
  readonly steps: 'build' | 'test'
  readonly onEvent: (event: VerifyEvent) => void
}

// Spec B2, B3, S6, S7. Snapshots each planned block and builds it, and with
// steps 'test' tests it, in isolation, dependencies first; the first failure
// stops it. A build another block in the plan pins is packed once it passes,
// and that block installs it through the stage, since it is not published
// yet. Then `then` gets the directory holding each snapshot under its key,
// and the snapshots and the stage are removed afterwards, whatever happens.
export async function verifyPlan<T>(
  plan: ShipPlan,
  opts: VerifyOptions,
  then: (staging: string) => Promise<T>,
): Promise<T> {
  const { exec } = opts
  const { scope, registries } = opts.universe.config
  const pinned = new Set(
    plan.items.flatMap((item) =>
      declaredDeps(item.manifest).map(([name, spec]) => `${name}@${spec}`),
    ),
  )
  const staging = await mkdtemp(join(tmpdir(), 'ashlar-ship-'))
  const stage = await createStage()
  try {
    for (const item of plan.items) {
      const dir = join(staging, item.key)
      await copyBlockFiles(item.source, dir)
      if (item.merged) await writeMerge(item.merged.result, dir)
      await writeJson(join(dir, 'package.json'), item.manifest)
      opts.onEvent({ type: 'verify-start', item })
      const kind = findKind(findEnv(opts.envs, item.envId), item.kind)
      const steps =
        opts.steps === 'test' ? [...kind.build, ...kind.test] : kind.build
      const pack = pinned.has(item.label) ? [packTask(stage)] : []
      const served = await serveStage({
        stage,
        scope,
        manifest: item.manifest,
        registry: opts.registry,
      })
      try {
        await runIsolated([...steps, ...pack], {
          block: {
            library: item.library,
            block: item.block,
            version: item.version,
            dir,
            manifest: item.manifest,
          },
          envId: item.envId,
          registries: served
            ? { ...registries, [scope]: served.url }
            : registries,
          exec,
          onEvent: opts.onEvent,
        })
      } catch (error) {
        if (!item.merged) throw error
        // The merge is in no workspace yet, so say how to get at it.
        throw new AshError(
          `${reason(error)}\nThat is your change to ${item.key} merged onto ${item.merged.onto}. Run \`ash update ${item.key}\` to bring the merge into your workspace, fix it there, then ship.`,
          { cause: error },
        )
      } finally {
        await served?.close()
      }
    }
    return await then(staging)
  } finally {
    await rm(staging, { recursive: true, force: true })
    await removeStage(stage)
  }
}

export interface RunShipOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  readonly registry: Registry
  readonly onEvent: (event: RunShipEvent) => void
}

// Ships a plan: verifies it (verifyPlan), so any failure writes nothing, and
// then the verified snapshots become version directories in one commit (S1,
// S2); a failed commit leaves nothing behind. The workspace is left as it is
// until the commit is pushed (recordShipped).
export async function runShip(
  plan: ShipPlan,
  opts: RunShipOptions,
): Promise<{ readonly commit: string }> {
  const { universe, exec } = opts
  const commit = await verifyPlan(
    plan,
    { ...opts, steps: 'test' },
    async (staging) => {
      // Only what this ship creates is committed, or removed again: never
      // an older version of a changed block.
      const paths = plan.items.map((item) =>
        relative(universe.root, item.created),
      )
      try {
        for (const item of plan.items) {
          await copyBlockFiles(join(staging, item.key), item.target)
        }
        return await commitPaths(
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
    },
  )
  opts.onEvent({ type: 'committed', commit })
  return { commit }
}

export type VerifyShipEvent =
  { readonly type: 'planned'; readonly plan: ShipPlan } | VerifyEvent

export interface VerifyShipOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  readonly registry: Registry
  readonly select?: readonly BlockRef[]
  readonly steps: 'build' | 'test'
  readonly onEvent: (event: VerifyShipEvent) => void
}

// Spec B1, B3. What `ash test --isolated` and `ash build --isolated` run:
// ship's plan, merges and the cascade included, at the default patch bump,
// verified the way ship verifies it. It reads the local universe without
// pulling, and writes nothing: no commit, no publish, no workspace change. A
// merge that conflicts fails, leaving the markers to `ash update`.
export async function verifyShip(opts: VerifyShipOptions): Promise<ShipPlan> {
  selectBlocks(
    await listWorkspaceBlocks(opts.workspace),
    opts.select,
    `${opts.steps} checks the versions ship would make`,
  )
  const plan = await planShip({ ...opts, bump: 'patch' })
  if (plan.conflicts.length > 0) {
    const list = plan.conflicts
      .map((m) => `${m.key} onto ${m.onto} (${m.result.conflicts.join(', ')})`)
      .join('; ')
    const keys = plan.conflicts.map((m) => m.key).join(' ')
    throw new AshError(
      `Not verified: merging your changes onto the newest versions conflicts, for ${list}. Run \`ash update ${keys}\` to bring the merges into your workspace and resolve them.`,
    )
  }
  opts.onEvent({ type: 'planned', plan })
  if (plan.items.length > 0) await verifyPlan(plan, opts, async () => {})
  return plan
}

// Spec S6, W6. Once the ship's commit is in the universe's upstream, each
// shipped block's workspace copy gets the files its version has (a merged
// block gets the merge) and its package.json, so it matches its base exactly,
// and the workspace records that base. A change that was already in the
// newest version takes that version the same way. Not before: a rejected
// push is redone by dropping the commit and shipping again, and a base
// recorded for a version that was never pushed would make that ship merge
// from the wrong place.
export async function recordShipped(
  plan: ShipPlan,
  workspace: Workspace,
): Promise<Workspace> {
  const bases: Record<string, string> = {}
  for (const item of plan.items) {
    // A cascaded version's source is its predecessor in the universe, which
    // never changes (U4); only a workspace copy that follows it is written.
    const dir = item.cascade ? item.cascade.follows : item.source
    if (dir === undefined) continue
    if (item.merged) await writeMerge(item.merged.result, dir)
    await writeJson(join(dir, 'package.json'), item.manifest)
    bases[item.key] = item.version
  }
  const resolved = plan.items.filter(
    (item) => workspace.config.merging[item.key],
  )
  let recorded = await recordBases(workspace, bases)
  if (resolved.length > 0) {
    recorded = await recordMerging(
      recorded,
      Object.fromEntries(resolved.map((item) => [item.key, undefined])),
    )
  }
  for (const merge of plan.caughtUp) recorded = await takeMerge(recorded, merge)
  return recorded
}

function commitMessage(items: readonly PlannedBlock[]): string {
  const own = items.filter((item) => !item.cascade)
  const cascaded = items.filter((item) => item.cascade)
  const list = (of: readonly PlannedBlock[]) =>
    of.map((item) => `- ${item.label}`).join('\n')
  const subject =
    own.length === 1 ? `Ship ${own[0]!.label}` : `Ship ${own.length} blocks`
  const body = own.length === 1 ? [] : [list(own)]
  if (cascaded.length > 0) {
    const dependents = cascaded.length === 1 ? 'dependent' : 'dependents'
    return [
      `${subject} and ${cascaded.length} ${dependents}`,
      ...body,
      `New versions of the blocks that depend on ${own.length === 1 ? 'it' : 'them'}:\n${list(cascaded)}`,
    ].join('\n\n')
  }
  return [subject, ...body].join('\n\n')
}

export type ShipEvent =
  | { readonly type: 'planned'; readonly plan: ShipPlan }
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
  // Fails early on a bad selection, before the network.
  selectBlocks(await listWorkspaceBlocks(opts.workspace), opts.select)
  // Every library: the cascade can reach any of them (V8).
  const { universe, upstream } = await syncUniverse(opts.universe, {
    exec,
    paths: (await listLibraries(opts.universe)).map((l) => l.name),
    onEvent,
  })
  const registry = opts.registryFor(universe)
  const plan = await planShip({ ...opts, universe, registry })
  if (plan.conflicts.length > 0) {
    // Like a rebase that stops: the conflicted blocks get the merge, markers
    // and all, and nothing is committed. Clean merges stay as they were and
    // merge the same way next time.
    let workspace = opts.workspace
    for (const merge of plan.conflicts) {
      workspace = await takeMerge(workspace, merge)
    }
    const list = plan.conflicts
      .map((m) => `${m.key} onto ${m.onto} (${m.result.conflicts.join(', ')})`)
      .join('; ')
    throw new AshError(
      `Nothing shipped: merging your changes onto the newest versions conflicts, for ${list}. The workspace now has each merge with conflict markers (<<<<<<< workspace); resolve them, then ship.`,
    )
  }
  onEvent({ type: 'planned', plan })
  if (plan.items.length === 0) {
    await recordShipped(plan, opts.workspace)
    return { plan, universe }
  }

  const { commit } = await runShip(plan, { ...opts, universe, registry })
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
