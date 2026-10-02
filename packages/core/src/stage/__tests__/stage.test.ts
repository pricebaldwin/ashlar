import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runIsolated } from '../../build/index.ts'
import { realExec, run } from '../../exec/index.ts'
import { writeJson } from '../../files.ts'
import {
  type BlockManifest,
  listLibraries,
  listVersions,
} from '../../library/index.ts'
import { packedFile } from '../../publish/index.ts'
import {
  fakeRegistry,
  makeUniverse,
  tempDir,
  writeVersion,
} from '../../testing.ts'
import {
  createStage,
  packedManifest,
  packTask,
  removeStage,
  type Stage,
  serveStage,
  type StagedRegistry,
} from '../index.ts'

// A tarball the way npm packs one, from a package.json and an index.js.
async function pack(manifest: Record<string, unknown>): Promise<string> {
  const dir = await tempDir()
  await writeJson(join(dir, 'package.json'), manifest)
  await writeFile(
    join(dir, 'index.js'),
    `export const name = '${manifest.name}'\n`,
  )
  const dest = await tempDir()
  const result = await run(
    realExec,
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', dest],
    { cwd: dir },
  )
  return join(dest, packedFile(result.stdout, String(manifest.name)))
}

const block = (
  name: string,
  dependencies: Record<string, string> = {},
): BlockManifest => ({
  name,
  version: '1.0.0',
  dependencies,
  ashlar: { kind: 'node' },
})

const stages: Stage[] = []
const servers: StagedRegistry[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const stage of stages.splice(0)) await removeStage(stage)
})

async function stage(): Promise<Stage> {
  const s = await createStage()
  stages.push(s)
  return s
}

interface Packument {
  readonly name: string
  readonly versions: Record<
    string,
    { readonly dist: { readonly tarball: string; readonly integrity: string } }
  >
}

async function getPackument(url: string): Promise<Packument> {
  const response = await fetch(url)
  expect(response.status).toBe(200)
  return (await response.json()) as Packument
}

describe('packedManifest', () => {
  it('reads package.json out of a packed tarball', async () => {
    const tarball = await pack({ name: '@test/ui.a', version: '1.2.3' })
    expect(packedManifest(await readFile(tarball))).toMatchObject({
      name: '@test/ui.a',
      version: '1.2.3',
    })
  })
})

describe('packTask', () => {
  it('packs a verified build and records it by label', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'a', '1.0.1', {
      files: { 'index.js': 'export {}\n' },
    })
    const [version] = await listVersions(
      universe,
      await listLibraries(universe),
    )
    const s = await stage()
    await runIsolated([packTask(s)], {
      block: version!,
      envId: 'e@1.0.0',
      registries: universe.config.registries,
      exec: realExec,
      onEvent: () => {},
    })
    const tarball = s.builds.get('@test/ui.a@1.0.1')!
    expect(tarball.startsWith(s.dir)).toBe(true)
    expect(packedManifest(await readFile(tarball))).toMatchObject({
      name: '@test/ui.a',
      version: '1.0.1',
    })
  })
})

describe('serveStage', () => {
  it('stays out of the way when nothing pinned is staged', async () => {
    const s = await stage()
    s.builds.set('@test/ui.a@1.0.1', '/nowhere.tgz')
    const registry = fakeRegistry({})
    const served = await serveStage({
      stage: s,
      scope: '@test',
      manifest: block('@test/ui.c', { '@test/ui.a': '1.0.0', zod: '^4.0.0' }),
      registry,
    })
    expect(served).toBeUndefined()
  })

  it('serves staged builds and the published versions they reach', async () => {
    const s = await stage()
    const a = await pack({ name: '@test/ui.a', version: '1.0.1' })
    const b = await pack({
      name: '@test/ui.b',
      version: '1.0.1',
      dependencies: { '@test/ui.a': '1.0.1', '@test/ui.x': '1.0.0' },
      peerDependencies: { react: '^19.0.0' },
    })
    s.builds.set('@test/ui.a@1.0.1', a)
    s.builds.set('@test/ui.b@1.0.1', b)
    const registry = fakeRegistry({})
    registry.tarballs.set(
      '@test/ui.x@1.0.0',
      await pack({ name: '@test/ui.x', version: '1.0.0' }),
    )
    // Pinned by something nothing reaches: never downloaded.
    registry.tarballs.set('@test/ui.y@1.0.0', '/nowhere.tgz')

    const served = await serveStage({
      stage: s,
      scope: '@test',
      manifest: block('@test/ui.c', { '@test/ui.b': '1.0.1' }),
      registry,
    })
    servers.push(served!)
    const { url } = served!
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)

    const packument = await getPackument(`${url}@test%2fui.b`)
    expect(packument).toMatchObject({
      name: '@test/ui.b',
      'dist-tags': { latest: '1.0.1' },
      versions: {
        '1.0.1': {
          name: '@test/ui.b',
          dependencies: { '@test/ui.a': '1.0.1', '@test/ui.x': '1.0.0' },
        },
      },
    })
    const { dist } = packument.versions['1.0.1']!
    const bytes = Buffer.from(await (await fetch(dist.tarball)).arrayBuffer())
    expect(bytes.equals(await readFile(b))).toBe(true)
    expect(dist.integrity).toBe(
      `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    )

    expect((await getPackument(`${url}@test%2fui.a`)).versions).toHaveProperty(
      '1.0.1',
    )
    expect((await getPackument(`${url}@test%2fui.x`)).versions).toHaveProperty(
      '1.0.0',
    )
    expect(s.downloads.has('@test/ui.x@1.0.0')).toBe(true)
    expect((await fetch(`${url}react`)).status).toBe(404)
    expect((await fetch(`${url}@test%2fui.y`)).status).toBe(404)
  })

  it('fails naming a published version it could not download', async () => {
    const s = await stage()
    s.builds.set(
      '@test/ui.b@1.0.1',
      await pack({
        name: '@test/ui.b',
        version: '1.0.1',
        dependencies: { '@test/ui.x': '1.0.0' },
      }),
    )
    await expect(
      serveStage({
        stage: s,
        scope: '@test',
        manifest: block('@test/ui.c', { '@test/ui.b': '1.0.1' }),
        registry: fakeRegistry({}),
      }),
    ).rejects.toThrow('@test/ui.x@1.0.0 is not in this fake')
  })
})
