// Publish: compare the universe to its registry and push every version the
// registry lacks, dependencies first and lower versions first. Rerunning is
// safe and finishes an earlier failed run. Never assigns versions and never
// publishes scratch. Spec P1-P6.

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compare, gt, prerelease } from 'semver'
import { runIsolated } from '../build/index.ts'
import { envForVersion, findEnv, findKind, type Env } from '../env/index.ts'
import { AshError } from '../errors.ts'
import { run, type Exec } from '../exec/index.ts'
import { isRecord } from '../files.ts'
import {
  type BlockVersion,
  declaredDeps,
  findLibrary,
  listLibraries,
  listVersions,
  versionLabel,
} from '../library/index.ts'
import type { PipelineEvent, Task } from '../pipeline/index.ts'
import { publishTarget, type Universe } from '../universe/index.ts'

export interface PackageInfo {
  // Every version the registry has, empty if it has none.
  readonly versions: ReadonlySet<string>
  // The registry's "latest" dist-tag, if any.
  readonly latest?: string
}

// Any npm-compatible registry: npmjs.com, Verdaccio, GitHub Packages.
export interface Registry {
  readonly url: string
  info(name: string): Promise<PackageInfo>
  // Saves one published version's tarball in `dest` and returns its path.
  download(name: string, version: string, dest: string): Promise<string>
  // Publishes the package in a directory under a dist-tag.
  publish(dir: string, opts: { readonly tag: string }): Promise<void>
}

// Talks to the registry serving one npm scope through the npm CLI, so
// authentication is whatever the user's npm config already says for that URL.
// Ashlar never handles credentials.
export function npmRegistry(url: string, scope: string, exec: Exec): Registry {
  // A user-level `<scope>:registry` setting beats --registry for scoped
  // packages, so name the scope's registry explicitly too.
  const target = ['--registry', url, `--${scope}:registry=${url}`]
  return {
    url,
    async info(name) {
      // Run outside any project so no project .npmrc gets a say.
      const result = await exec(
        'npm',
        ['view', name, 'versions', 'dist-tags', '--json', ...target],
        { cwd: tmpdir() },
      )
      if (result.code !== 0) {
        if (/E404/.test(result.stdout + result.stderr)) {
          return { versions: new Set() }
        }
        throw new AshError(
          `could not read ${name} from ${url}\n${tail(result.stderr.trim() || result.stdout.trim())}`,
        )
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        throw new AshError(
          `could not read ${name} from ${url}: npm view did not print JSON\n${tail(result.stdout)}`,
        )
      }
      if (!isRecord(parsed)) {
        throw new AshError(
          `could not read ${name} from ${url}: unexpected npm view output`,
        )
      }
      // npm prints a bare string when there is exactly one version.
      const { versions, 'dist-tags': tags } = parsed
      const list = Array.isArray(versions) ? versions : [versions]
      const latest = isRecord(tags) ? tags.latest : undefined
      return {
        versions: new Set(list.filter((v) => typeof v === 'string')),
        latest: typeof latest === 'string' ? latest : undefined,
      }
    },
    async download(name, version, dest) {
      const result = await run(
        exec,
        'npm',
        [
          'pack',
          `${name}@${version}`,
          '--json',
          '--ignore-scripts',
          '--pack-destination',
          dest,
          ...target,
        ],
        { cwd: tmpdir() },
      )
      return join(dest, packedFile(result.stdout, `${name}@${version}`))
    },
    async publish(dir, { tag }) {
      // --ignore-scripts: a block's own lifecycle scripts never run here.
      await run(
        exec,
        'npm',
        ['publish', '--ignore-scripts', '--tag', tag, ...target],
        { cwd: dir },
      )
    },
  }
}

// The file `npm pack --json` says it wrote.
export function packedFile(stdout: string, what: string): string {
  try {
    const [packed] = JSON.parse(stdout) as [{ filename?: unknown }]
    if (typeof packed.filename === 'string') return packed.filename
  } catch {
    // Reported below.
  }
  throw new AshError(`npm pack ${what} did not say which file it wrote`)
}

export function universeRegistry(universe: Universe, exec: Exec): Registry {
  return npmRegistry(
    publishTarget(universe.config),
    universe.config.scope,
    exec,
  )
}

export interface PlannedVersion {
  readonly version: BlockVersion
  readonly label: string
  readonly envId: string
  readonly kind: string
  readonly tag: string
}

export interface PublishPlan {
  readonly registry: Registry
  readonly items: readonly PlannedVersion[]
}

export interface PlanPublishOptions {
  readonly universe: Universe
  readonly registry: Registry
  readonly envs: readonly Env[]
  // Limits the plan to one library, plus whatever missing versions in other
  // libraries it depends on, since those have to go first (spec P6).
  readonly library?: string
}

// Works out what to publish without building anything. Fails early on a
// version whose env or kind this ash does not know, and on a pin to a block
// version that exists neither in the universe nor on the registry.
export async function planPublish(
  opts: PlanPublishOptions,
): Promise<PublishPlan> {
  const { universe, registry } = opts
  const all = await listVersions(universe, await listLibraries(universe))
  const chosen = opts.library
    ? all.filter((v) => v.library.name === opts.library)
    : all
  if (opts.library) await findLibrary(universe, opts.library)

  const infos = new Map<string, Promise<PackageInfo>>()
  const info = (name: string) => {
    if (!infos.has(name)) infos.set(name, registry.info(name))
    return infos.get(name)!
  }
  await inBatches([...new Set(chosen.map((v) => v.manifest.name))], 8, info)

  const byKey = new Map(all.map((v) => [versionLabel(v), v]))
  const missing = new Map<string, BlockVersion>()
  const visit = async (v: BlockVersion): Promise<void> => {
    const label = versionLabel(v)
    if (missing.has(label)) return
    if ((await info(v.manifest.name)).versions.has(v.version)) return
    missing.set(label, v)
    for (const [name, spec] of declaredDeps(v.manifest)) {
      if (!name.startsWith(`${universe.config.scope}/`)) continue
      const dep = byKey.get(`${name}@${spec}`)
      if (dep) await visit(dep)
      else if (!(await info(name)).versions.has(spec)) {
        throw new AshError(
          `${label} depends on ${name}@${spec}, which is neither in this universe nor on ${registry.url}`,
        )
      }
    }
  }
  for (const v of chosen) await visit(v)

  const order = publishOrder([...missing.values()])
  const items: PlannedVersion[] = []
  for (const version of order) {
    const envId = envForVersion(version, universe.config)
    const kind = version.manifest.ashlar.kind
    findKind(findEnv(opts.envs, envId), kind)
    const tag = distTag(version.version, await info(version.manifest.name))
    items.push({ version, label: versionLabel(version), envId, kind, tag })
  }
  return { registry, items }
}

// A prerelease never becomes latest. A stable version below the registry's
// current latest fills a gap without moving latest backwards.
export function distTag(version: string, info: PackageInfo): string {
  if (prerelease(version)) return 'next'
  return info.latest && gt(info.latest, version) ? 'backfill' : 'latest'
}

export type PublishEvent =
  | PipelineEvent
  | { readonly type: 'version-start'; readonly item: PlannedVersion }

export interface RunPublishOptions {
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly exec: Exec
  readonly onEvent: (event: PublishEvent) => void
}

// Builds and pushes each planned version in order, each in its own temporary
// copy of its version directory. Stops at the first failure; what was pushed
// stays pushed, and a rerun picks up from there.
export async function runPublish(
  plan: PublishPlan,
  opts: RunPublishOptions,
): Promise<void> {
  for (const item of plan.items) {
    opts.onEvent({ type: 'version-start', item })
    const kind = findKind(findEnv(opts.envs, item.envId), item.kind)
    await runIsolated([...kind.build, pushTask(plan.registry, item.tag)], {
      block: item.version,
      envId: item.envId,
      registries: opts.universe.config.registries,
      exec: opts.exec,
      onEvent: opts.onEvent,
    })
  }
}

function pushTask(registry: Registry, tag: string): Task {
  return {
    name: 'push',
    async run(ctx) {
      await registry.publish(ctx.workDir, { tag })
      ctx.log(`published to ${registry.url} as ${tag}`)
    },
  }
}

// Spec P6. A dependency on another missing version in this universe goes
// first, and within one package lower versions go first. Ties break by name,
// then version, so the order is deterministic.
export function publishOrder(
  versions: readonly BlockVersion[],
): BlockVersion[] {
  const byKey = new Map(versions.map((v) => [versionLabel(v), v]))
  const after = new Map<string, Set<string>>()
  const blockers = new Map<string, number>()
  for (const k of byKey.keys()) {
    after.set(k, new Set())
    blockers.set(k, 0)
  }
  const edge = (from: string, to: string) => {
    if (from === to || after.get(from)!.has(to)) return
    after.get(from)!.add(to)
    blockers.set(to, blockers.get(to)! + 1)
  }
  for (const v of versions) {
    for (const [name, spec] of declaredDeps(v.manifest)) {
      const dep = `${name}@${spec}`
      if (byKey.has(dep)) edge(dep, versionLabel(v))
    }
  }
  const byName = new Map<string, BlockVersion[]>()
  for (const v of versions) {
    byName.set(v.manifest.name, [...(byName.get(v.manifest.name) ?? []), v])
  }
  for (const [name, list] of byName) {
    const sorted = list.map((v) => v.version).sort(compare)
    for (let i = 1; i < sorted.length; i++) {
      edge(`${name}@${sorted[i - 1]}`, `${name}@${sorted[i]}`)
    }
  }

  const byOrder = (a: BlockVersion, b: BlockVersion) =>
    a.manifest.name.localeCompare(b.manifest.name) ||
    compare(a.version, b.version)
  const ready = versions.filter((v) => blockers.get(versionLabel(v)) === 0)
  const order: BlockVersion[] = []
  while (ready.length > 0) {
    ready.sort(byOrder)
    const next = ready.shift()!
    order.push(next)
    for (const k of after.get(versionLabel(next))!) {
      const left = blockers.get(k)! - 1
      blockers.set(k, left)
      if (left === 0) ready.push(byKey.get(k)!)
    }
  }
  if (order.length !== versions.length) {
    const stuck = versions.filter((v) => !order.includes(v)).map(versionLabel)
    throw new AshError(`dependency cycle between ${stuck.join(', ')}`)
  }
  return order
}

async function inBatches<T>(
  items: readonly T[],
  size: number,
  fn: (item: T) => Promise<unknown>,
): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn))
  }
}

function tail(text: string, lines = 10): string {
  return text.split('\n').slice(-lines).join('\n')
}
