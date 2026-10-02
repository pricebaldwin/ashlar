// Staged builds: versions a ship has verified but not yet published, which a
// dependent verified later in the same ship must still install (open
// question 19). Each is packed once its tests pass. A dependent that pins one
// installs through a registry on loopback that serves the universe's scope:
// the staged builds as packed, and every other version it needs as the real
// registry has it, downloaded with the npm CLI so the user's own login
// applies. The env only sees another URL for the scope in `ctx.registries`,
// so its install is unchanged (E8), and so is the manifest it verifies
// (S6). pnpm reads overrides from a pnpm-workspace.yaml, but not under the
// --ignore-workspace that env-default 0.1.0 installs with.
// Spec S3, S7, B2.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { compare } from 'semver'
import { AshError } from '../errors.ts'
import { run } from '../exec/index.ts'
import { isRecord } from '../files.ts'
import { pinsOf } from '../graph/index.ts'
import { type BlockManifest, versionLabel } from '../library/index.ts'
import type { Task } from '../pipeline/index.ts'
import { packedFile, type Registry } from '../publish/index.ts'

export interface Stage {
  // Packed builds and downloaded versions, until the ship ends.
  readonly dir: string
  // @scope/library.block@version to its packed build.
  readonly builds: Map<string, string>
  // The same, for published versions downloaded so far.
  readonly downloads: Map<string, string>
}

export async function createStage(): Promise<Stage> {
  return {
    dir: await mkdtemp(join(tmpdir(), 'ashlar-stage-')),
    builds: new Map(),
    downloads: new Map(),
  }
}

export async function removeStage(stage: Stage): Promise<void> {
  await rm(stage.dir, { recursive: true, force: true })
}

// Packs a verified build the way publish would push it. Runs after test, in
// the same work dir, so what a dependent installs is what was tested.
export function packTask(stage: Stage): Task {
  return {
    name: 'pack',
    async run(ctx) {
      const label = versionLabel(ctx.block)
      const dest = join(stage.dir, 'builds')
      await mkdir(dest, { recursive: true })
      const result = await run(
        ctx.exec,
        'npm',
        ['pack', '--json', '--ignore-scripts', '--pack-destination', dest],
        { cwd: ctx.workDir },
      )
      stage.builds.set(label, join(dest, packedFile(result.stdout, label)))
      ctx.log('packed for blocks that pin it in this ship')
    },
  }
}

// The package.json in a tarball npm packed, at package/package.json.
export function packedManifest(tarball: Buffer): Record<string, unknown> {
  const tar = gunzipSync(tarball)
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512)
    const field = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .split('\0')[0]!
    const name = field(0, 100)
    if (name === '') break
    const prefix = field(345, 155)
    const size = Number.parseInt(field(124, 12).trim() || '0', 8)
    if ((prefix ? `${prefix}/${name}` : name) === 'package/package.json') {
      const manifest: unknown = JSON.parse(
        tar.subarray(at + 512, at + 512 + size).toString('utf8'),
      )
      if (isRecord(manifest)) return manifest
      break
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  throw new AshError('a packed tarball has no package/package.json')
}

export interface StagedRegistry {
  readonly url: string
  close(): Promise<void>
}

// What installing a package brings with it: dependencies and peers (pnpm
// installs missing peers). A dependency's devDependencies never install.
const INSTALLED = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

// A published version was published before this ship, so it can't pin a
// build the ship staged; only the block being verified can. Once any of its
// direct pins is staged, its whole scope comes from the stage: the staged
// builds, plus everything else in the scope the install reaches, downloaded.
// With no staged pin it returns undefined, and the install uses the real
// registry as it always has.
export async function serveStage(opts: {
  readonly stage: Stage
  readonly scope: string
  readonly manifest: BlockManifest
  readonly registry: Registry
}): Promise<StagedRegistry | undefined> {
  const { stage, scope } = opts
  const roots = pinsOf(scope, opts.manifest)
    .filter((pin) => pin.key !== undefined)
    .map((pin) => `${pin.name}@${pin.spec}`)
  if (!roots.some((label) => stage.builds.has(label))) return undefined

  const files: string[] = []
  const versions = new Map<string, Map<string, Served>>()
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const label = queue.shift()!
    if (seen.has(label)) continue
    seen.add(label)
    const at = label.lastIndexOf('@')
    const [name, version] = [label.slice(0, at), label.slice(at + 1)]
    const path =
      stage.builds.get(label) ?? (await download(stage, opts.registry, label))
    const tarball = await readFile(path)
    const manifest = packedManifest(tarball)
    files.push(path)
    const byVersion = versions.get(name) ?? new Map<string, Served>()
    byVersion.set(version, {
      manifest,
      file: files.length - 1,
      integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
      shasum: createHash('sha1').update(tarball).digest('hex'),
    })
    versions.set(name, byVersion)
    for (const field of INSTALLED) {
      const deps = manifest[field]
      if (!isRecord(deps)) continue
      for (const [dep, spec] of Object.entries(deps)) {
        if (dep.startsWith(`${scope}/`)) queue.push(`${dep}@${String(spec)}`)
      }
    }
  }

  let base = ''
  const server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? '/').split('?')[0]!)
    const file = /^\/-\/(\d+)\.tgz$/.exec(path)
    if (file && files[Number(file[1])] !== undefined) {
      readFile(files[Number(file[1])]!).then(
        (tarball) => {
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
          })
          response.end(tarball)
        },
        () => {
          response.writeHead(500)
          response.end()
        },
      )
      return
    }
    const byVersion = versions.get(path.slice(1))
    if (!byVersion) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{"error":"not found"}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(packument(path.slice(1), byVersion, base)))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return {
    url: base,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

interface Served {
  readonly manifest: Record<string, unknown>
  // Its tarball's index in the files served at /-/<index>.tgz.
  readonly file: number
  readonly integrity: string
  readonly shasum: string
}

// These builds are verified here and installed by nobody else, so they are
// dated far enough back that a minimum release age never holds them up.
const PUBLISHED = '2000-01-01T00:00:00.000Z'

// What a registry answers for a package name: its versions and where each
// tarball is.
function packument(
  name: string,
  byVersion: ReadonlyMap<string, Served>,
  base: string,
): Record<string, unknown> {
  const list = [...byVersion.keys()].sort(compare)
  return {
    name,
    'dist-tags': { latest: list.at(-1) },
    versions: Object.fromEntries(
      list.map((version) => {
        const { manifest, file, integrity, shasum } = byVersion.get(version)!
        const tarball = `${base}-/${file}.tgz`
        return [version, { ...manifest, dist: { tarball, integrity, shasum } }]
      }),
    ),
    time: Object.fromEntries([
      ['created', PUBLISHED],
      ['modified', PUBLISHED],
      ...list.map((version) => [version, PUBLISHED]),
    ]),
  }
}

async function download(
  stage: Stage,
  registry: Registry,
  label: string,
): Promise<string> {
  const known = stage.downloads.get(label)
  if (known) return known
  const at = label.lastIndexOf('@')
  const dest = join(stage.dir, 'downloads')
  await mkdir(dest, { recursive: true })
  const path = await registry.download(
    label.slice(0, at),
    label.slice(at + 1),
    dest,
  )
  stage.downloads.set(label, path)
  return path
}
