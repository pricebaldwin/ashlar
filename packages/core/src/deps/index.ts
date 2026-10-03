// Dependencies: npm packages installed into one block and inherited by its
// dependents, shared single copies via peers, exact pins within the
// universe, and semi-manual pins across universes. Also which kinds of block
// a kind may pin. Spec D1-D4, open question 13.

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prerelease, rcompare, satisfies, valid, validRange } from 'semver'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { isRecord, readJson, writeJson } from '../files.ts'
import { loadGraph, newestVersion } from '../graph/index.ts'
import { bumpVersion, FIRST_BASE, packageName } from '../identity/index.ts'
import { findLibrary, parseBlockManifest } from '../library/index.ts'
import type { Registry } from '../publish/index.ts'
import type { Universe } from '../universe/index.ts'
import {
  findWorkspaceBlock,
  listWorkspaceBlocks,
  type Workspace,
} from '../workspace/index.ts'

// Spec open question 13. Why a block of `kind` may not pin a block of
// `pinnedKind`, or undefined when its kind allows it. Kind names are compared
// as written, across envs.
export function kindPinProblem(opts: {
  readonly key: string
  readonly env: Env
  readonly kind: string
  // name@version
  readonly pin: string
  readonly pinnedKind: string
}): string | undefined {
  const { key, env, kind, pin, pinnedKind } = opts
  const allowed = findKind(env, kind).mayPin
  if (!allowed || allowed.includes(pinnedKind)) return undefined
  const list =
    allowed.length === 1
      ? allowed[0]
      : `${allowed.slice(0, -1).join(', ')} and ${allowed.at(-1)}`
  const hint =
    kind !== 'shared' && pinnedKind !== 'shared' && allowed.includes('shared')
      ? ' Move what both need into a shared block.'
      : ''
  return `${key} (${kind}) pins ${pin}, a ${pinnedKind} block. ${kind} blocks may pin only ${list} blocks (${env.id}).${hint}`
}

export interface InstallOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  // The universe's registry, which a pin on another block must be on.
  readonly registry: Registry
  readonly block: { readonly library: string; readonly block: string }
  // name, or name@range; for a block of the universe, an exact version.
  readonly spec: string
  // Into devDependencies: only the block's own build and tests use it.
  readonly dev: boolean
  readonly now?: Date
}

export interface Installed {
  readonly name: string
  // What the package.json says now.
  readonly range: string
  readonly field: 'dependencies' | 'devDependencies'
  // What it said before, in either field.
  readonly previous?: string
  readonly note?: string
}

// pnpm holds back versions newer than a day (its minimum release age), so a
// range resolving to one couldn't install.
const SETTLED_MS = 24 * 60 * 60 * 1000

// Spec D1, D3, K9: `ash install`. Adds a dependency to a workspace block's
// package.json. A package from npm gets a caret range on its newest stable
// version that is at least a day old. A block of the universe gets an exact
// pin (D3): the version the workspace has it at, its first version when it
// is new here, or else its newest, which must be published; and its kind
// must be one the block's kind may pin. Nothing an env provides can be
// declared: its peers and its toolchain.
export async function installDependency(
  opts: InstallOptions,
): Promise<Installed> {
  const { workspace, universe } = opts
  const { scope } = universe.config
  const b = await findWorkspaceBlock(
    workspace,
    opts.block.library,
    opts.block.block,
  )
  if (workspace.config.merging[b.key]) {
    throw new AshError(
      `${b.key} still has conflicts from a merge; resolve them before changing its dependencies`,
    )
  }
  const file = join(b.dir, 'package.json')
  const name = packageName(scope, b.library, b.block)
  const raw = await readJson(file)
  const manifest = parseBlockManifest(raw, file, { name })
  const library = await findLibrary(universe, b.library)
  const env = findEnv(
    opts.envs,
    resolveEnv({
      block: manifest.ashlar.env,
      library: library.config.env,
      universe: universe.config.env,
    }),
  )
  const { kind } = manifest.ashlar
  const kindDef = findKind(env, kind)
  const { name: dep, range } = splitSpec(opts.spec)
  if (dep === name) throw new AshError(`${b.key} can't depend on itself`)

  let installed: { readonly range: string; readonly note?: string }
  if (dep.startsWith(`${scope}/`)) {
    installed = await pinBlock({ ...opts, dep, range, key: b.key, env, kind })
  } else {
    if (kindDef.dev && dep in kindDef.dev.peers) {
      throw new AshError(
        `${kind} blocks get ${dep} from their env (${env.id}), so a block doesn't declare it`,
      )
    }
    if (
      kindDef.dev &&
      (dep in kindDef.dev.toolchain ||
        dep in (kindDef.dev.stories?.toolchain ?? {}))
    ) {
      throw new AshError(
        `${dep} is part of ${env.id}'s toolchain for ${kind} blocks, which the env installs itself`,
      )
    }
    installed = await resolveNpm({ ...opts, dep, range })
  }

  const field = opts.dev ? 'devDependencies' : 'dependencies'
  const record = raw as Record<string, unknown>
  let previous: string | undefined
  const next: Record<string, unknown> = { ...record }
  for (const f of ['dependencies', 'devDependencies'] as const) {
    const deps = isRecord(record[f]) ? { ...record[f] } : undefined
    if (deps && typeof deps[dep] === 'string') {
      previous = deps[dep] as string
      delete deps[dep]
    }
    if (deps) next[f] = deps
  }
  const target = isRecord(next[field]) ? { ...next[field] } : {}
  target[dep] = installed.range
  next[field] = Object.fromEntries(
    Object.keys(target)
      .sort()
      .map((key) => [key, target[key]]),
  )
  for (const f of ['dependencies', 'devDependencies'] as const) {
    if (isRecord(next[f]) && Object.keys(next[f]).length === 0) delete next[f]
  }
  await writeJson(file, next)
  return {
    name: dep,
    range: installed.range,
    field,
    ...(previous !== undefined && { previous }),
    ...(installed.note && { note: installed.note }),
  }
}

function splitSpec(spec: string): { name: string; range?: string } {
  const text = spec.trim()
  const at = text.indexOf('@', text.startsWith('@') ? 1 : 0)
  const name = at > 0 ? text.slice(0, at) : text
  const range = at > 0 ? text.slice(at + 1) : undefined
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new AshError(`"${spec}" is not an npm package name`)
  }
  if (range !== undefined && validRange(range) === null) {
    throw new AshError(`"${spec}": ${range} is not a version or range`)
  }
  return range === undefined ? { name } : { name, range }
}

async function resolveNpm(opts: {
  readonly exec: Exec
  readonly universe: Universe
  readonly dep: string
  readonly range?: string
  readonly now?: Date
}): Promise<{ readonly range: string; readonly note?: string }> {
  const { dep, range } = opts
  // A scope the universe maps to a registry is installed from there (V4).
  const scope = dep.startsWith('@') ? dep.slice(0, dep.indexOf('/')) : ''
  const url = opts.universe.config.registries[scope]
  const flags = url ? ['--registry', url, `--${scope}:registry=${url}`] : []
  const result = await opts.exec(
    'npm',
    ['view', dep, 'versions', 'time', '--json', ...flags],
    { cwd: tmpdir() },
  )
  if (result.code !== 0) {
    throw new AshError(
      /E404/.test(result.stdout + result.stderr)
        ? `there is no package named ${dep}`
        : `could not look up ${dep}\n${result.stderr.trim()}`,
    )
  }
  const parsed: unknown = JSON.parse(result.stdout)
  if (!isRecord(parsed)) throw new AshError(`could not read ${dep}'s versions`)
  const versions = (
    Array.isArray(parsed.versions) ? parsed.versions : [parsed.versions]
  ).filter((v): v is string => typeof v === 'string')
  const time = isRecord(parsed.time) ? parsed.time : {}
  const exact = range !== undefined && valid(range) === range
  const candidates = versions
    .filter(
      (v) =>
        (exact || !prerelease(v)) &&
        (range === undefined || satisfies(v, range)),
    )
    .sort(rcompare)
  if (candidates.length === 0) {
    throw new AshError(
      range === undefined
        ? `${dep} has no stable version`
        : `no version of ${dep} matches ${range}`,
    )
  }
  const now = (opts.now ?? new Date()).getTime()
  const settled = candidates.find((v) => {
    const published = time[v]
    return (
      typeof published === 'string' && now - Date.parse(published) >= SETTLED_MS
    )
  })
  const chosen = settled ?? candidates[0]!
  return {
    range: exact ? chosen : `^${chosen}`,
    ...(!settled && {
      note: `${dep}@${chosen} was published less than a day ago, so pnpm may hold it back for now`,
    }),
  }
}

// Spec D3: a pin on a block of the universe is exact.
async function pinBlock(opts: {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly registry: Registry
  readonly dep: string
  readonly range?: string
  readonly key: string
  readonly env: Env
  readonly kind: string
  readonly dev: boolean
}): Promise<{ readonly range: string }> {
  const { workspace, universe, dep, range } = opts
  if (range !== undefined && valid(range) !== range) {
    throw new AshError(
      `${dep} is a block in this universe, so it is pinned at an exact version, not ${range}`,
    )
  }
  const pinnedKey = dep.slice(universe.config.scope.length + 1)
  const blocks = await listWorkspaceBlocks(workspace)
  const here = blocks.find((b) => b.key === pinnedKey)
  const base = workspace.config.bases[pinnedKey]
  let version: string
  let pinnedKind: string
  if (here && (range === undefined || range === (base ?? FIRST_VERSION))) {
    // What the harness links and ship moves: its base, or its first version.
    version = base ?? FIRST_VERSION
    const file = join(here.dir, 'package.json')
    pinnedKind = parseBlockManifest(await readJson(file), file, { name: dep })
      .ashlar.kind
  } else {
    const graph = await loadGraph(universe)
    const found =
      range === undefined
        ? newestVersion(graph, pinnedKey)
        : graph.versions.get(`${dep}@${range}`)
    if (!found) {
      throw new AshError(
        range === undefined
          ? `${dep} is neither in this workspace nor in the universe`
          : `${dep}@${range} is not in the universe`,
      )
    }
    if (!(await opts.registry.info(dep)).versions.has(found.version)) {
      throw new AshError(
        `${dep}@${found.version} is not on ${opts.registry.url} yet, so nothing could install it. Run \`ash publish\` first.`,
      )
    }
    version = found.version
    pinnedKind = found.manifest.ashlar.kind
  }
  if (!opts.dev) {
    const problem = kindPinProblem({
      key: opts.key,
      env: opts.env,
      kind: opts.kind,
      pin: `${dep}@${version}`,
      pinnedKind,
    })
    if (problem) throw new AshError(problem)
  }
  return { range: version }
}

// What ship gives a new block at the default bump (S4).
const FIRST_VERSION = bumpVersion(FIRST_BASE, 'patch')
