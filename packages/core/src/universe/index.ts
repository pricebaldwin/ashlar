// The universe: one git repo holding every block, described by
// ashlar.universe.json (npm scope, scope-to-registry map, default env,
// publish mode). Credentials never live here; npm reads them from the user's
// npm config. Created or cloned by `ash setup`, then found from anywhere
// through the user config. Commands that commit keep it in step with its git
// upstream. Spec V1-V8, P4.

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, isRecord, readJson, writeJson } from '../files.ts'
import {
  aheadBehind,
  cloneRepo,
  commitPaths,
  fastForward,
  fetchRemote,
  type GitIdentity,
  initRepo,
  pushUpstream,
  setRepoIdentity,
  trackedChanges,
  type Upstream,
  upstreamOf,
} from '../git/index.ts'
import { isValidScope } from '../identity/index.ts'
import { readUserConfig, userConfigPath } from '../user/index.ts'

export const UNIVERSE_FILE = 'ashlar.universe.json'
export const SCRATCH_DIR = '_scratch'

export type PublishMode = 'on-ship' | 'manual'

export interface UniverseConfig {
  readonly scope: string
  // npm scope to registry URL. The universe's own scope is the publish
  // target; the rest are scopes its blocks may install from.
  readonly registries: Readonly<Record<string, string>>
  readonly env: string
  readonly publish: PublishMode
}

export interface Universe {
  readonly root: string
  readonly config: UniverseConfig
}

export function publishTarget(config: UniverseConfig): string {
  return config.registries[config.scope]!
}

export function parseUniverseConfig(
  raw: unknown,
  source: string,
): UniverseConfig {
  try {
    if (!isRecord(raw)) throw new AshError('expected a JSON object')
    const { scope, registries, env, publish } = raw
    if (typeof scope !== 'string') throw new AshError('"scope" is missing')
    assertScope(scope)
    if (!isRecord(registries)) {
      throw new AshError('"registries" must map npm scopes to registry URLs')
    }
    const urls: Record<string, string> = {}
    for (const [key, url] of Object.entries(registries)) {
      assertScope(key)
      if (typeof url !== 'string') {
        throw new AshError(`the registry for ${key} must be a URL string`)
      }
      urls[key] = normalizeRegistryUrl(url)
    }
    if (!(scope in urls)) {
      throw new AshError(
        `"registries" has no entry for ${scope}, the universe's own scope, so there is nowhere to publish`,
      )
    }
    if (typeof env !== 'string' || env === '') {
      throw new AshError(
        '"env" must name an env, like "@ashlar/env-default@0.1.0"',
      )
    }
    if (publish !== 'on-ship' && publish !== 'manual') {
      throw new AshError('"publish" must be "on-ship" or "manual"')
    }
    return { scope, registries: urls, env, publish }
  } catch (error) {
    if (error instanceof AshError) {
      throw new AshError(`${source}: ${error.message}`)
    }
    throw error
  }
}

export function assertScope(scope: string): void {
  if (!isValidScope(scope)) {
    throw new AshError(
      `"${scope}" is not an npm scope (expected something like @acme)`,
    )
  }
}

// Registries are compared and keyed by URL (npm keys credentials the same
// way), so they always end in a slash.
export function normalizeRegistryUrl(url: string): string {
  // "host:4873" parses as a URL with the protocol "host:", so catch a missing
  // protocol before URL does.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    throw new AshError(
      `"${url}" is missing http:// or https:// at the start, like http://${url.replace(/^\/+/, '')}`,
    )
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new AshError(`"${url}" is not a registry URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AshError(`"${url}" is not an http or https registry URL`)
  }
  // The URL is committed in ashlar.universe.json and printed, so it must not
  // carry credentials (spec V5).
  if (parsed.username || parsed.password) {
    throw new AshError(
      'a registry URL must not contain a user name or password. Log in with npm instead; Ashlar uses your npm config.',
    )
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

export async function isUniverse(dir: string): Promise<boolean> {
  return exists(join(dir, UNIVERSE_FILE))
}

// What is at a path, for deciding whether a universe can be created or
// cloned there: only a missing or empty directory will do.
export type DirState = 'missing' | 'empty' | 'universe' | 'occupied' | 'file'

export async function dirState(dir: string): Promise<DirState> {
  if (!(await exists(dir))) return 'missing'
  if (!(await stat(dir)).isDirectory()) return 'file'
  if (await isUniverse(dir)) return 'universe'
  return (await readdir(dir)).length === 0 ? 'empty' : 'occupied'
}

export function dirProblem(dir: string, state: DirState): string | undefined {
  if (state === 'missing' || state === 'empty') return undefined
  if (state === 'file') return `${dir} is a file, not a directory`
  if (state === 'universe') return `${dir} is already a universe`
  return `${dir} already has files in it. Use a new or empty directory.`
}

// The nearest directory at or above `start` holding ashlar.universe.json.
export async function findUniverseRoot(
  start: string,
): Promise<string | undefined> {
  let dir = resolve(start)
  for (;;) {
    if (await isUniverse(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export async function loadUniverse(root: string): Promise<Universe> {
  const file = join(root, UNIVERSE_FILE)
  if (!(await exists(file))) {
    throw new AshError(`${root} is not a universe: it has no ${UNIVERSE_FILE}`)
  }
  return { root, config: parseUniverseConfig(await readJson(file), file) }
}

// The universe a command acts on. Inside a universe directory, that one, so a
// second checkout can be worked on directly; otherwise the one `ash setup`
// recorded in the user config (spec V7).
export async function resolveUniverse(opts: {
  readonly cwd: string
  readonly configDir: string
}): Promise<Universe> {
  const here = await findUniverseRoot(opts.cwd)
  if (here) return loadUniverse(here)
  const { universe } = await readUserConfig(opts.configDir)
  if (!universe) {
    throw new AshError(
      'no universe is set up on this machine. Run `ash setup` to create or clone one.',
    )
  }
  if (!(await isUniverse(universe))) {
    throw new AshError(
      `${userConfigPath(opts.configDir)} points at ${universe}, which is not a universe any more. Run \`ash setup\` to point at it again.`,
    )
  }
  return loadUniverse(universe)
}

export type SyncEvent =
  | {
      readonly type: 'pulled'
      readonly upstream: string
      readonly commits: number
    }
  | {
      // Local commits the upstream lacks; the next push takes them along.
      readonly type: 'unpushed'
      readonly upstream: string
      readonly commits: number
    }
  | { readonly type: 'pushed'; readonly upstream: string }

export interface SyncOptions {
  readonly exec: Exec
  // What the command will change, relative to the universe root. Tracked
  // changes there (or in the universe config) would end up in its commit or
  // block the fast-forward, so they stop it.
  readonly paths: readonly string[]
  readonly onEvent?: (event: SyncEvent) => void
}

export interface SyncedUniverse {
  // Reloaded when the fast-forward brought new commits.
  readonly universe: Universe
  // Where to push afterwards; undefined when the universe has no upstream.
  readonly upstream?: Upstream
}

// Spec V8. Brings the universe up to date with its upstream before a command
// commits to it: refuses tracked changes in what the command touches,
// fetches, fast-forwards, and refuses when local and upstream have diverged.
// With no upstream there is nothing to sync, and the command acts locally.
export async function syncUniverse(
  universe: Universe,
  opts: SyncOptions,
): Promise<SyncedUniverse> {
  const { root } = universe
  const dirty = await trackedChanges(opts.exec, root, [
    UNIVERSE_FILE,
    ...opts.paths,
  ])
  if (dirty.length > 0) {
    throw new AshError(
      `the universe at ${root} has uncommitted changes in ${dirty.join(', ')}. Commit or discard them, then rerun.`,
    )
  }
  const upstream = await upstreamOf(opts.exec, root)
  if (!upstream) return { universe }
  await fetchRemote(opts.exec, root, upstream.remote)
  const { ahead, behind } = await aheadBehind(opts.exec, root)
  if (ahead > 0 && behind > 0) {
    throw new AshError(
      `the universe at ${root} has diverged from ${upstream.display} (${ahead} local, ${behind} remote commits). Reconcile it with git, then rerun.`,
    )
  }
  if (ahead > 0) {
    opts.onEvent?.({
      type: 'unpushed',
      upstream: upstream.display,
      commits: ahead,
    })
  }
  if (behind === 0) return { universe, upstream }
  await fastForward(opts.exec, root)
  opts.onEvent?.({
    type: 'pulled',
    upstream: upstream.display,
    commits: behind,
  })
  return { universe: await loadUniverse(root), upstream }
}

// Pushes what a command just committed. A failed push (someone pushed
// first, or no network) is an AshError carrying git's reason; the caller says what that
// leaves behind. No upstream, no push.
export async function pushUniverse(
  universe: Universe,
  opts: {
    readonly exec: Exec
    readonly upstream?: Upstream
    readonly onEvent?: (event: SyncEvent) => void
  },
): Promise<void> {
  if (!opts.upstream) return
  try {
    await pushUpstream(opts.exec, universe.root, opts.upstream)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AshError(
      `the push to ${opts.upstream.display} failed\n${reason}`,
      { cause: error },
    )
  }
  opts.onEvent?.({ type: 'pushed', upstream: opts.upstream.display })
}

export interface CreateUniverseOptions {
  readonly dir: string
  readonly scope: string
  readonly registry: string
  readonly env: string
  readonly exec: Exec
  // Set on this repo before its first commit, when git has none of its own.
  readonly identity?: GitIdentity
}

// Creates the repo with its config, a scratch area, and a first commit.
// Refuses a directory that already has anything in it.
export async function createUniverse(
  opts: CreateUniverseOptions,
): Promise<Universe> {
  assertScope(opts.scope)
  const config: UniverseConfig = {
    scope: opts.scope,
    registries: { [opts.scope]: normalizeRegistryUrl(opts.registry) },
    env: opts.env,
    publish: 'on-ship',
  }
  const root = resolve(opts.dir)
  const state = await dirState(root)
  const problem = dirProblem(root, state)
  if (problem) throw new AshError(problem)
  const existed = state === 'empty'
  try {
    await mkdir(join(root, SCRATCH_DIR), { recursive: true })
    await writeFile(join(root, SCRATCH_DIR, '.gitkeep'), '')
    await writeJson(join(root, UNIVERSE_FILE), config)
    // Anchored to <library>/<block>/<version>/dist, so a library or block
    // named dist is still tracked.
    await writeFile(join(root, '.gitignore'), 'node_modules/\n/*/*/*/dist/\n')
    await writeFile(join(root, 'README.md'), readme(config))
    await initRepo(opts.exec, root)
    if (opts.identity) await setRepoIdentity(opts.exec, root, opts.identity)
    await commitPaths(opts.exec, root, `Create universe ${config.scope}`, ['.'])
  } catch (error) {
    await restore(root, existed)
    throw error
  }
  return { root, config }
}

export interface CloneUniverseOptions {
  readonly url: string
  readonly dir: string
  readonly exec: Exec
  readonly identity?: GitIdentity
}

// Clones an existing universe, for a second machine or a teammate. Refuses a
// directory that already has anything in it, and removes the clone again if
// the repo turns out not to be a universe.
export async function cloneUniverse(
  opts: CloneUniverseOptions,
): Promise<Universe> {
  const root = resolve(opts.dir)
  const state = await dirState(root)
  const problem = dirProblem(root, state)
  if (problem) throw new AshError(problem)
  const existed = state === 'empty'
  await mkdir(dirname(root), { recursive: true })
  await cloneRepo(opts.exec, opts.url, root, dirname(root))
  try {
    if (!(await isUniverse(root))) {
      throw new AshError(
        `${opts.url} is not an Ashlar universe: it has no ${UNIVERSE_FILE} at its root`,
      )
    }
    const universe = await loadUniverse(root)
    if (opts.identity) await setRepoIdentity(opts.exec, root, opts.identity)
    return universe
  } catch (error) {
    await restore(root, existed)
    throw error
  }
}

// Puts a directory back the way it was before a failed create or clone, so
// fixing the cause and rerunning works.
async function restore(root: string, existed: boolean): Promise<void> {
  if (existed) {
    for (const entry of await readdir(root)) {
      await rm(join(root, entry), { recursive: true, force: true })
    }
  } else {
    await rm(root, { recursive: true, force: true })
  }
}

function readme(config: UniverseConfig): string {
  return `# ${config.scope} universe

An Ashlar universe. Every block lives here, in libraries (one directory each). Each shipped version is its own immutable directory, \`<library>/<block>/<version>/\`, published as \`${config.scope}/<library>.<block>\`.

Change blocks in a workspace and ship them back, rather than editing this repo directly. \`_scratch/\` holds unfinished work and is never published. \`_templates/\` holds templates of the universe's own, which \`ash create\` starts new blocks from; make one from a workspace block with \`ash template create\`.

Publishes to ${publishTarget(config)}.
`
}
