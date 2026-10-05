// A workspace: any directory set up with `ash init`, where blocks are made
// and changed as source under blocks/<library>/<block>/. Its
// .ashlar/workspace.json records the universe's scope, as a guard, the base
// version of each block, and optionally a default library. It never records
// where the universe is: that comes from the user config (V7). Spec W1-W8.

import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { type Env, findKind, newBlockEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import { exists, isRecord, readJson, writeJson } from '../files.ts'
import { loadGraph, newestVersion } from '../graph/index.ts'
import {
  type BlockRef,
  blockKey,
  FIRST_BASE,
  formatBlockRef,
  isExactVersion,
  isValidName,
  isValidScope,
  packageName,
} from '../identity/index.ts'
import {
  type BlockVersion,
  copyBlockFiles,
  findLibrary,
} from '../library/index.ts'
import { type MergeResult, writeMerge } from '../merge/index.ts'
import { copyTemplate, findTemplate, type Template } from '../template/index.ts'
import { findUniverseRoot, type Universe } from '../universe/index.ts'

export const WORKSPACE_DIR = '.ashlar'
export const WORKSPACE_FILE = 'workspace.json'
export const BLOCKS_DIR = 'blocks'

export interface WorkspaceConfig {
  readonly scope: string
  // The library `.block` names a block in on the command line (U8), set by
  // `ash init --library`. Absent from the file when unset.
  readonly library?: string
  // library.block to the universe version it came from (spec W6).
  readonly bases: Readonly<Record<string, string>>
  // Blocks a merge left conflicts in (S5), by library.block. Ship refuses
  // them until the conflicts are gone. Absent from the file when empty.
  readonly merging: Readonly<Record<string, Merging>>
}

export interface Merging {
  // The base the workspace's change was made on, and the newest version it
  // was merged onto, which is the block's base now.
  readonly from: string
  readonly onto: string
  // The files left with conflicts, relative to the block.
  readonly files: readonly string[]
}

export interface Workspace {
  readonly root: string
  readonly config: WorkspaceConfig
}

export function workspaceFile(root: string): string {
  return join(root, WORKSPACE_DIR, WORKSPACE_FILE)
}

export function blockDir(
  workspace: Workspace,
  library: string,
  block: string,
): string {
  return join(workspace.root, BLOCKS_DIR, library, block)
}

const KEY = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/

export function parseWorkspaceConfig(
  raw: unknown,
  source: string,
): WorkspaceConfig {
  const bad = (why: string) => new AshError(`${source}: ${why}`)
  if (!isRecord(raw)) throw bad('expected a JSON object')
  const { scope, library, bases } = raw
  if (typeof scope !== 'string' || !isValidScope(scope)) {
    throw bad('"scope" must be the universe\'s npm scope, like "@acme"')
  }
  if (
    library !== undefined &&
    (typeof library !== 'string' || !isValidName(library))
  ) {
    throw bad('"library" must be a library name, like "ui"')
  }
  if (!isRecord(bases)) {
    throw bad('"bases" must map library.block to a version')
  }
  for (const [key, version] of Object.entries(bases)) {
    if (!KEY.test(key)) throw bad(`"bases": "${key}" is not library.block`)
    if (typeof version !== 'string' || !isExactVersion(version)) {
      throw bad(`"bases": ${key} must name an exact version, like 1.0.0`)
    }
  }
  const merging = raw.merging ?? {}
  if (!isRecord(merging)) {
    throw bad('"merging" must map library.block to a merge')
  }
  for (const [key, entry] of Object.entries(merging)) {
    const version = (v: unknown) => typeof v === 'string' && isExactVersion(v)
    if (
      !KEY.test(key) ||
      !isRecord(entry) ||
      !version(entry.from) ||
      !version(entry.onto) ||
      !Array.isArray(entry.files) ||
      !entry.files.every((f) => typeof f === 'string')
    ) {
      throw bad(
        `"merging": ${key} must give "from" and "onto" versions and the "files" left with conflicts`,
      )
    }
  }
  return {
    scope,
    ...(library === undefined ? {} : { library }),
    bases: bases as Record<string, string>,
    merging: merging as Record<string, Merging>,
  }
}

// The nearest directory at or above `start` holding .ashlar/workspace.json.
export async function findWorkspaceRoot(
  start: string,
): Promise<string | undefined> {
  let dir = resolve(start)
  for (;;) {
    if (await exists(workspaceFile(dir))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export async function loadWorkspace(root: string): Promise<Workspace> {
  const file = workspaceFile(root)
  return { root, config: parseWorkspaceConfig(await readJson(file), file) }
}

// The workspace a command acts on: the nearest one at or above `cwd`, which
// must belong to the universe in use (spec W2, W7).
export async function resolveWorkspace(opts: {
  readonly cwd: string
  readonly universe: Universe
}): Promise<Workspace> {
  const root = await findWorkspaceRoot(opts.cwd)
  if (!root) {
    throw new AshError(
      `not in a workspace: no ${WORKSPACE_DIR}/ in ${opts.cwd} or above. Run \`ash init\` in the directory you want to work in.`,
    )
  }
  const workspace = await loadWorkspace(root)
  checkScope(workspace, opts.universe)
  return workspace
}

function checkScope(workspace: Workspace, universe: Universe): void {
  if (workspace.config.scope !== universe.config.scope) {
    throw new AshError(
      `the workspace at ${workspace.root} belongs to ${workspace.config.scope}, but the universe in use is ${universe.config.scope} at ${universe.root}`,
    )
  }
}

// Makes `dir` a workspace for the universe (spec W1, W7). Rerunning it at a
// workspace root changes nothing but the default library, when one is given
// (W2). Refuses inside a universe (L3), inside another workspace, next to a
// blocks/ that isn't a workspace's (W3), and a library the universe lacks.
export async function initWorkspace(opts: {
  readonly dir: string
  readonly universe: Universe
  readonly library?: string
}): Promise<{ readonly workspace: Workspace; readonly created: boolean }> {
  const dir = resolve(opts.dir)
  const { library } = opts
  const universeRoot = await findUniverseRoot(dir)
  if (universeRoot) {
    throw new AshError(
      `${dir} is inside the universe at ${universeRoot}. Make a workspace outside it, and ship changes back.`,
    )
  }
  if (library !== undefined) await findLibrary(opts.universe, library)
  const existing = await findWorkspaceRoot(dir)
  if (existing === dir) {
    const workspace = await loadWorkspace(dir)
    checkScope(workspace, opts.universe)
    return {
      workspace:
        library === undefined || library === workspace.config.library
          ? workspace
          : await recordLibrary(workspace, library),
      created: false,
    }
  }
  if (existing) {
    throw new AshError(`${dir} is inside the workspace at ${existing}`)
  }
  if (await exists(join(dir, BLOCKS_DIR))) {
    throw new AshError(
      `${dir} already has a ${BLOCKS_DIR}/ directory, which is where a workspace keeps its blocks. Use another directory.`,
    )
  }
  const scope = opts.universe.config.scope
  const named = library === undefined ? {} : { library }
  await mkdir(join(dir, WORKSPACE_DIR), { recursive: true })
  await writeJson(workspaceFile(dir), { scope, ...named, bases: {} })
  return {
    workspace: {
      root: dir,
      config: { scope, ...named, bases: {}, merging: {} },
    },
    created: true,
  }
}

// Sets the default library, right after the scope, keeping every other key.
async function recordLibrary(
  workspace: Workspace,
  library: string,
): Promise<Workspace> {
  const file = workspaceFile(workspace.root)
  const {
    scope,
    library: _old,
    ...rest
  } = (await readJson(file)) as Record<string, unknown>
  await writeJson(file, { scope, library, ...rest })
  return { root: workspace.root, config: { ...workspace.config, library } }
}

export interface WorkspaceBlock {
  readonly library: string
  readonly block: string
  // library.block
  readonly key: string
  readonly dir: string
}

// Every block directory under blocks/<library>/<block>/, sorted.
export async function listWorkspaceBlocks(
  workspace: Workspace,
): Promise<WorkspaceBlock[]> {
  const root = join(workspace.root, BLOCKS_DIR)
  if (!(await exists(root))) return []
  const blocks: WorkspaceBlock[] = []
  for (const library of await subdirectories(root)) {
    for (const block of await subdirectories(join(root, library))) {
      blocks.push({
        library,
        block,
        key: blockKey(library, block),
        dir: blockDir(workspace, library, block),
      })
    }
  }
  return blocks
}

// A block in the workspace, by library and block.
export async function findWorkspaceBlock(
  workspace: Workspace,
  library: string,
  block: string,
): Promise<WorkspaceBlock> {
  const key = blockKey(library, block)
  const dir = blockDir(workspace, library, block)
  if (!(await exists(dir))) {
    throw new AshError(
      `${key} is not in this workspace. Start it with \`ash create\`.`,
    )
  }
  return { library, block, key, dir }
}

export interface NewBlockOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly library: string
  readonly block: string
}

export interface NewBlock {
  readonly library: string
  readonly block: string
  // library.block
  readonly key: string
  readonly dir: string
  readonly name: string
  // The env it will resolve to, whose kinds it can be created as.
  readonly env: Env
}

// Spec section 6 (Create): the library exists, and the block is in neither
// the universe nor the workspace yet. Says where the block goes and which env
// it gets, so `ash create` can check a typed block before it asks the kind.
export async function checkNewBlock(opts: NewBlockOptions): Promise<NewBlock> {
  const { workspace, universe, block } = opts
  const library = await findLibrary(universe, opts.library)
  const key = blockKey(library.name, block)
  const shipped = join(library.dir, block)
  if (await exists(shipped)) {
    throw new AshError(`${key} already exists in the universe at ${shipped}`)
  }
  const dir = blockDir(workspace, library.name, block)
  if (await exists(dir)) {
    throw new AshError(`${key} already exists in this workspace at ${dir}`)
  }
  const env = newBlockEnv(opts.envs, universe.config, library.config)
  const name = packageName(universe.config.scope, library.name, block)
  return { library: library.name, block, key, dir, name, env }
}

export interface CreateBlockOptions extends NewBlockOptions {
  // A kind of the block's env, for that kind's built-in template, or a
  // template of the universe's own (spec K4-K7).
  readonly template: string
}

export interface CreatedBlock {
  readonly dir: string
  readonly name: string
  readonly kind: string
  readonly envId: string
  readonly template: Template
}

// Spec section 6 (Create). Writes a new block from a template, in the env it
// will resolve to. It has no base, so ship treats it as new.
export async function createBlock(
  opts: CreateBlockOptions,
): Promise<CreatedBlock> {
  const { library, block } = opts
  const { dir, name, env } = await checkNewBlock(opts)
  const template = await findTemplate(opts.universe, env, opts.template)
  const { kind } = template
  try {
    let fields: Record<string, unknown> = {}
    if (template.source === 'universe') {
      fields = await copyTemplate(template, dir)
    } else {
      for (const [path, text] of Object.entries(
        findKind(env, kind).template({ library, block, name }),
      )) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), text)
      }
    }
    // Written last, so a template can't replace it. Ship assigns the
    // version; this one only stands in until then. ESM, so the block's
    // source is ESM wherever it is imported from, as it is when built (K5).
    await mkdir(dir, { recursive: true })
    await writeJson(join(dir, 'package.json'), {
      name,
      version: FIRST_BASE,
      type: 'module',
      ...fields,
      ashlar: { kind },
    })
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  return { dir, name, kind, envId: env.id, template }
}

export interface AddedBlock {
  // library.block
  readonly key: string
  readonly version: BlockVersion
  readonly dir: string
  // The block's newest version, when the one added is older: a change to it
  // ships merged onto that (S5).
  readonly newest?: string
}

export interface AddResult {
  readonly added: readonly AddedBlock[]
  // Blocks of a library left out, with why: already in the workspace, or no
  // stable version to add.
  readonly skipped: readonly { readonly key: string; readonly why: string }[]
  readonly workspace: Workspace
}

// Spec section 6 (Add), W6. Copies a version's files into the workspace as
// they are, package.json included, so the block matches its base until it is
// changed, and records that version as its base. A block defaults to its
// newest version; a library adds the newest of each of its blocks, leaving
// out those the workspace has. Reads the local checkout without fetching,
// like create: an out-of-date base only means a merge when it ships.
export async function addBlocks(opts: {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly ref: BlockRef
}): Promise<AddResult> {
  const { workspace, universe, ref } = opts
  const graph = await loadGraph(universe)
  const chosen: BlockVersion[] = []
  const skipped: { key: string; why: string }[] = []
  if (ref.type === 'library') {
    await findLibrary(universe, ref.library)
    const keys = [...graph.blocks.keys()]
      .filter((key) => key.startsWith(`${ref.library}.`))
      .sort()
    if (keys.length === 0) {
      throw new AshError(`library ${ref.library} has no blocks yet`)
    }
    for (const key of keys) {
      const newest = newestVersion(graph, key)
      const [library, block] = key.split('.') as [string, string]
      if (await exists(blockDir(workspace, library, block))) {
        skipped.push({ key, why: 'already in this workspace' })
      } else if (!newest) {
        skipped.push({ key, why: 'has only prereleases; add one by version' })
      } else {
        chosen.push(newest)
      }
    }
  } else {
    const key = blockKey(ref.library, ref.block)
    const versions = graph.blocks.get(key)
    if (!versions) {
      throw new AshError(
        `${key} is not in the universe at ${universe.root}. Start a new block with \`ash create\`.`,
      )
    }
    const dir = blockDir(workspace, ref.library, ref.block)
    if (await exists(dir)) {
      throw new AshError(`${key} is already in this workspace at ${dir}`)
    }
    const list = versions.map((v) => v.version).join(', ')
    const version =
      ref.version === undefined
        ? newestVersion(graph, key)
        : versions.find((v) => v.version === ref.version)
    if (!version) {
      throw new AshError(
        ref.version === undefined
          ? `${key} has only prereleases (${list}). Add one by version, like ${formatBlockRef({ ...ref, version: versions.at(-1)!.version })}.`
          : `${key} has no version ${ref.version}. It has ${list}.`,
      )
    }
    chosen.push(version)
  }

  const added: AddedBlock[] = []
  try {
    for (const version of chosen) {
      const key = blockKey(version.library.name, version.block)
      const dir = blockDir(workspace, version.library.name, version.block)
      const newest = newestVersion(graph, key)
      added.push({
        key,
        version,
        dir,
        newest: newest && newest !== version ? newest.version : undefined,
      })
      await copyBlockFiles(version.dir, dir)
    }
  } catch (error) {
    for (const block of added) {
      await rm(block.dir, { recursive: true, force: true })
    }
    throw error
  }
  const updated = await recordBases(
    workspace,
    Object.fromEntries(added.map((b) => [b.key, b.version.version])),
  )
  return { added, skipped, workspace: updated }
}

// Records where blocks came from (spec W6), keeping every other base and
// any keys this version of ash doesn't know.
export async function recordBases(
  workspace: Workspace,
  bases: Readonly<Record<string, string>>,
): Promise<Workspace> {
  const file = workspaceFile(workspace.root)
  const raw = await readJson(file)
  const current = parseWorkspaceConfig(raw, file)
  const merged = { ...current.bases, ...bases }
  const sorted = Object.fromEntries(
    Object.keys(merged)
      .sort()
      .map((key) => [key, merged[key]!]),
  )
  await writeJson(file, { ...(raw as object), bases: sorted })
  return { root: workspace.root, config: { ...current, bases: sorted } }
}

// A workspace block's change merged onto its block's newest version (S5).
export interface WorkspaceMerge {
  // library.block
  readonly key: string
  // The block's directory in the workspace.
  readonly dir: string
  // The base the change was made on, and the newest version it merged onto.
  readonly from: string
  readonly onto: string
  readonly result: MergeResult
}

// Writes a merge into the workspace block and records the version it merged
// onto as the block's base, and, when the merge left conflicts, the block as
// merging until they are resolved.
export async function takeMerge(
  workspace: Workspace,
  merge: WorkspaceMerge,
): Promise<Workspace> {
  await writeMerge(merge.result, merge.dir)
  const based = await recordBases(workspace, { [merge.key]: merge.onto })
  if (merge.result.conflicts.length === 0) return based
  return recordMerging(based, {
    [merge.key]: {
      from: merge.from,
      onto: merge.onto,
      files: merge.result.conflicts,
    },
  })
}

// Records blocks a merge left conflicts in, or with undefined, that their
// conflicts are gone (S5). Keeps every other key, and leaves "merging" out
// of the file once nothing is left in it.
export async function recordMerging(
  workspace: Workspace,
  entries: Readonly<Record<string, Merging | undefined>>,
): Promise<Workspace> {
  const file = workspaceFile(workspace.root)
  const raw = await readJson(file)
  const current = parseWorkspaceConfig(raw, file)
  const merged: Record<string, Merging> = { ...current.merging }
  for (const [key, entry] of Object.entries(entries)) {
    if (entry) merged[key] = entry
    else delete merged[key]
  }
  const merging = Object.fromEntries(
    Object.keys(merged)
      .sort()
      .map((key) => [key, merged[key]!]),
  )
  const { merging: _old, ...rest } = raw as Record<string, unknown>
  await writeJson(
    file,
    Object.keys(merging).length > 0 ? { ...rest, merging } : rest,
  )
  return { root: workspace.root, config: { ...current, merging } }
}

async function subdirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
  for (const name of names) {
    if (!isValidName(name)) {
      throw new AshError(
        `${join(dir, name)}: library and block directories are named with lowercase letters, digits, and dashes`,
      )
    }
  }
  return names
}
