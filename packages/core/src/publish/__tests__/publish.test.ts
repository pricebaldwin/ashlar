import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../env/index.ts'
import type { Exec, ExecResult } from '../../exec/index.ts'
import type { BlockVersion } from '../../library/index.ts'
import { makeUniverse, TEST_ENV_ID, writeVersion } from '../../testing.ts'
import {
  distTag,
  npmRegistry,
  type PackageInfo,
  planPublish,
  publishOrder,
  type PublishEvent,
  type Registry,
  runPublish,
} from '../index.ts'

const URL = 'https://registry.example.com/'

function scripted(result: Partial<ExecResult>, calls: string[][] = []): Exec {
  return async (command, args) => {
    calls.push([command, ...args])
    return { code: 0, stdout: '', stderr: '', ...result }
  }
}

describe('npmRegistry', () => {
  it('reads versions and dist-tags, naming the scope registry explicitly', async () => {
    const calls: string[][] = []
    const stdout = JSON.stringify({
      versions: ['1.0.0', '1.0.1', '2.0.0-beta.1'],
      'dist-tags': { latest: '1.0.1', next: '2.0.0-beta.1' },
    })
    const registry = npmRegistry(URL, '@acme', scripted({ stdout }, calls))
    expect(await registry.info('@acme/ui.button')).toEqual({
      versions: new Set(['1.0.0', '1.0.1', '2.0.0-beta.1']),
      latest: '1.0.1',
    })
    expect(calls[0]).toEqual([
      'npm',
      'view',
      '@acme/ui.button',
      'versions',
      'dist-tags',
      '--json',
      '--registry',
      URL,
      `--@acme:registry=${URL}`,
    ])
  })

  it('accepts the bare string npm prints for a single version', async () => {
    const stdout = '{"versions":"0.0.1","dist-tags":{"latest":"0.0.1"}}'
    const registry = npmRegistry(URL, '@acme', scripted({ stdout }))
    expect((await registry.info('@acme/a.b')).versions).toEqual(
      new Set(['0.0.1']),
    )
  })

  it('treats a 404 as no versions', async () => {
    const registry = npmRegistry(
      URL,
      '@acme',
      scripted({
        code: 1,
        stdout: '{"error":{"code":"E404","summary":"Not found"}}',
      }),
    )
    expect(await registry.info('@acme/a.b')).toEqual({ versions: new Set() })
  })

  it('fails on any other error with what npm said', async () => {
    const registry = npmRegistry(
      URL,
      '@acme',
      scripted({ code: 1, stderr: 'npm error code ECONNREFUSED' }),
    )
    await expect(registry.info('@acme/a.b')).rejects.toThrow('ECONNREFUSED')
  })

  it('fails cleanly when npm prints something that is not JSON', async () => {
    const registry = npmRegistry(
      URL,
      '@acme',
      scripted({ stdout: 'npm notice hi' }),
    )
    await expect(registry.info('@acme/a.b')).rejects.toThrow(
      'did not print JSON',
    )
  })

  it('publishes without running lifecycle scripts', async () => {
    const calls: string[][] = []
    await npmRegistry(URL, '@acme', scripted({}, calls)).publish('/work', {
      tag: 'latest',
    })
    expect(calls[0]).toEqual([
      'npm',
      'publish',
      '--ignore-scripts',
      '--tag',
      'latest',
      '--registry',
      URL,
      `--@acme:registry=${URL}`,
    ])
  })
})

describe('distTag', () => {
  const info = (latest?: string): PackageInfo => ({
    versions: new Set(),
    latest,
  })

  it('makes a new highest version latest', () => {
    expect(distTag('1.0.1', info('1.0.0'))).toBe('latest')
    expect(distTag('1.0.0', info())).toBe('latest')
  })

  it('fills a gap below latest without moving it', () => {
    expect(distTag('1.5.0', info('2.0.0'))).toBe('backfill')
  })

  it('never makes a prerelease latest', () => {
    expect(distTag('2.0.0-beta.1', info('1.0.0'))).toBe('next')
    expect(distTag('1.0.0-rc.1', info())).toBe('next')
  })
})

function v(
  name: string,
  version: string,
  deps: Partial<
    Pick<BlockVersion['manifest'], 'dependencies' | 'devDependencies'>
  > = {},
): BlockVersion {
  return {
    library: { name: 'ui', dir: '/u/ui', config: {} },
    block: name,
    version,
    dir: `/u/ui/${name}/${version}`,
    manifest: {
      name: `@acme/ui.${name}`,
      version,
      ...deps,
      ashlar: { kind: 'node' },
    },
  }
}

describe('publishOrder', () => {
  const labels = (list: BlockVersion[]) =>
    list.map((x) => `${x.block}@${x.version}`)

  it('puts dependencies first and lower versions first', () => {
    const order = publishOrder([
      v('card', '1.0.1', { dependencies: { '@acme/ui.button': '1.0.1' } }),
      v('button', '1.0.1'),
      v('card', '1.0.0', {
        dependencies: { '@acme/ui.button': '1.0.0', react: '19.0.0' },
      }),
      v('button', '1.0.0'),
      v('avatar', '2.0.0'),
    ])
    expect(labels(order)).toEqual([
      'avatar@2.0.0',
      'button@1.0.0',
      'button@1.0.1',
      'card@1.0.0',
      'card@1.0.1',
    ])
  })

  it('counts devDependencies, since the build installs them', () => {
    const order = publishOrder([
      v('alpha', '1.0.0', { devDependencies: { '@acme/ui.zeta': '1.0.0' } }),
      v('zeta', '1.0.0'),
    ])
    expect(labels(order)).toEqual(['zeta@1.0.0', 'alpha@1.0.0'])
  })

  it('reports a cycle', () => {
    expect(() =>
      publishOrder([
        v('a', '1.0.0', { dependencies: { '@acme/ui.b': '1.0.0' } }),
        v('b', '1.0.0', { dependencies: { '@acme/ui.a': '1.0.0' } }),
      ]),
    ).toThrow('dependency cycle')
  })
})

type FakeRegistry = Registry & { pushed: string[]; asked: string[] }

function fakeRegistry(
  have: Record<string, string[]>,
  latest: Record<string, string> = {},
): FakeRegistry {
  const pushed: string[] = []
  const asked: string[] = []
  return {
    url: 'http://fake.invalid/',
    pushed,
    asked,
    async info(name) {
      asked.push(name)
      return { versions: new Set(have[name] ?? []), latest: latest[name] }
    },
    async publish(dir, { tag }) {
      const manifest = JSON.parse(
        await readFile(join(dir, 'package.json'), 'utf8'),
      )
      pushed.push(`${manifest.name}@${manifest.version}:${tag}`)
      have[manifest.name] = [...(have[manifest.name] ?? []), manifest.version]
    },
  }
}

// An env whose only kind records where it ran and what it found there.
function testEnv(seen: string[] = []): Env {
  return {
    id: TEST_ENV_ID,
    kinds: {
      node: {
        build: [
          {
            name: 'build',
            async run(ctx) {
              seen.push(ctx.workDir)
              seen.push(...(await readdir(ctx.workDir, { recursive: true })))
            },
          },
        ],
        test: [],
        template: () => ({}),
      },
    },
  }
}

describe('planPublish', () => {
  it('plans only what the registry lacks, in publish order', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.0.0')
    await writeVersion(universe, 'ui', 'button', '1.0.1')
    await writeVersion(universe, 'ui', 'card', '1.0.0', {
      manifest: { dependencies: { '@test/ui.button': '1.0.1' } },
    })
    const registry = fakeRegistry(
      { '@test/ui.button': ['1.0.0'] },
      { '@test/ui.button': '1.0.0' },
    )
    const plan = await planPublish({ universe, registry, envs: [testEnv()] })
    expect(plan.items.map((i) => `${i.label}:${i.tag}`)).toEqual([
      '@test/ui.button@1.0.1:latest',
      '@test/ui.card@1.0.0:latest',
    ])
  })

  it('tags a gap below the registry latest so latest stays put', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.5.0')
    const registry = fakeRegistry(
      { '@test/ui.button': ['2.0.0', '3.0.0-beta.1'] },
      { '@test/ui.button': '2.0.0' },
    )
    const plan = await planPublish({ universe, registry, envs: [testEnv()] })
    expect(plan.items.map((i) => i.tag)).toEqual(['backfill'])
  })

  it('limits itself to one library plus the missing versions it depends on', async () => {
    const universe = await makeUniverse({ libraries: ['ui', 'data', 'docs'] })
    await writeVersion(universe, 'ui', 'grid', '1.0.0', {
      manifest: { dependencies: { '@test/data.slice': '1.0.0' } },
    })
    await writeVersion(universe, 'data', 'slice', '1.0.0')
    await writeVersion(universe, 'docs', 'intro', '1.0.0')
    const registry = fakeRegistry({})
    const plan = await planPublish({
      universe,
      registry,
      envs: [testEnv()],
      library: 'ui',
    })
    expect(plan.items.map((i) => i.label)).toEqual([
      '@test/data.slice@1.0.0',
      '@test/ui.grid@1.0.0',
    ])
    expect(registry.asked).not.toContain('@test/docs.intro')
  })

  it('fails on a pin to a version that exists nowhere', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'grid', '1.0.0', {
      manifest: { dependencies: { '@test/ui.cell': '9.9.9' } },
    })
    await expect(
      planPublish({ universe, registry: fakeRegistry({}), envs: [testEnv()] }),
    ).rejects.toThrow(
      'depends on @test/ui.cell@9.9.9, which is neither in this universe nor on',
    )
  })

  it('accepts a pin to a version only the registry has', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'grid', '1.0.0', {
      manifest: { dependencies: { '@test/ui.cell': '0.1.0' } },
    })
    const registry = fakeRegistry({ '@test/ui.cell': ['0.1.0'] })
    const plan = await planPublish({ universe, registry, envs: [testEnv()] })
    expect(plan.items.map((i) => i.label)).toEqual(['@test/ui.grid@1.0.0'])
  })

  it('names the library when it does not exist', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await expect(
      planPublish({
        universe,
        registry: fakeRegistry({}),
        envs: [testEnv()],
        library: 'nope',
      }),
    ).rejects.toThrow('no library named "nope"')
  })

  it('never plans scratch', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, '_scratch', 'grid', '0.0.1')
    const plan = await planPublish({
      universe,
      registry: fakeRegistry({}),
      envs: [testEnv()],
    })
    expect(plan.items).toEqual([])
  })

  it('fails before building anything when a kind is unknown', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.0.0', {
      kind: 'react-client',
    })
    await expect(
      planPublish({ universe, registry: fakeRegistry({}), envs: [testEnv()] }),
    ).rejects.toThrow('has no kind "react-client"')
  })

  it('asks the registry once per package', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.0.0')
    await writeVersion(universe, 'ui', 'button', '1.0.1')
    const registry = fakeRegistry({})
    await planPublish({ universe, registry, envs: [testEnv()] })
    expect(registry.asked).toEqual(['@test/ui.button'])
  })
})

describe('runPublish', () => {
  it('builds each version in a private copy, pushes it, and cleans up', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.0.0', {
      files: {
        'src/index.ts': 'export {}',
        'src/dist/kept.ts': 'export {}',
        'node_modules/junk/index.js': '',
        'dist/old.js': '',
      },
    })
    const registry = fakeRegistry({})
    const seen: string[] = []
    const events: PublishEvent[] = []
    const envs = [testEnv(seen)]
    const plan = await planPublish({ universe, registry, envs })
    await runPublish(plan, {
      universe,
      envs,
      exec: scripted({}),
      onEvent: (e) => events.push(e),
    })

    const [workDir, ...files] = seen
    expect(workDir).not.toContain(universe.root)
    expect(files.sort()).toEqual([
      'package.json',
      'src',
      join('src', 'dist'),
      join('src', 'dist', 'kept.ts'),
      join('src', 'index.ts'),
    ])
    await expect(access(workDir!)).rejects.toThrow()
    expect(registry.pushed).toEqual(['@test/ui.button@1.0.0:latest'])
    expect(
      events.map((e) =>
        e.type === 'version-start' ? e.item.label : `${e.type}:${e.task}`,
      ),
    ).toEqual([
      '@test/ui.button@1.0.0',
      'task-start:build',
      'task-done:build',
      'task-start:push',
      'task-log:push',
      'task-done:push',
    ])
  })

  it('stops at the first failure, cleans up, and a rerun finishes the job', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.0.0')
    await writeVersion(universe, 'ui', 'card', '1.0.0', {
      manifest: { dependencies: { '@test/ui.button': '1.0.0' } },
    })
    await writeVersion(universe, 'ui', 'card', '1.0.1', {
      manifest: { dependencies: { '@test/ui.button': '1.0.0' } },
    })
    const registry = fakeRegistry({})
    const publish = registry.publish
    let failures = 1
    registry.publish = async (dir, opts) => {
      const { name, version } = JSON.parse(
        await readFile(join(dir, 'package.json'), 'utf8'),
      )
      if (`${name}@${version}` === '@test/ui.card@1.0.0' && failures-- > 0) {
        throw new Error('E503 registry busy')
      }
      return publish(dir, opts)
    }
    const seen: string[] = []
    const envs = [testEnv(seen)]

    const first = await planPublish({ universe, registry, envs })
    await expect(
      runPublish(first, {
        universe,
        envs,
        exec: scripted({}),
        onEvent: () => {},
      }),
    ).rejects.toThrow('@test/ui.card@1.0.0: push failed: E503 registry busy')
    expect(registry.pushed).toEqual(['@test/ui.button@1.0.0:latest'])
    for (const dir of seen.filter((s) => s.startsWith('/'))) {
      await expect(access(dir)).rejects.toThrow()
    }

    const rerun = await planPublish({ universe, registry, envs })
    expect(rerun.items.map((i) => i.label)).toEqual([
      '@test/ui.card@1.0.0',
      '@test/ui.card@1.0.1',
    ])
    await runPublish(rerun, {
      universe,
      envs,
      exec: scripted({}),
      onEvent: () => {},
    })
    expect(registry.pushed).toEqual([
      '@test/ui.button@1.0.0:latest',
      '@test/ui.card@1.0.0:latest',
      '@test/ui.card@1.0.1:latest',
    ])
  })
})
