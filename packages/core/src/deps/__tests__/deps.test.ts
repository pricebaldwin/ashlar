import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env, Kind } from '../../env/index.ts'
import { type Exec, realExec } from '../../exec/index.ts'
import { writeJson } from '../../files.ts'
import {
  type FakeRegistry,
  fakeRegistry,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import { createBlock, initWorkspace } from '../../workspace/index.ts'
import { installDependency, kindPinProblem } from '../index.ts'

const base: Kind = testEnv().kinds.node!
const env: Env = {
  id: '@acme/env@1.0.0',
  kinds: {
    node: { ...base, mayPin: ['node', 'shared'] },
    shared: { ...base, mayPin: ['shared'] },
    'react-client': { ...base, mayPin: ['react-client', 'shared'] },
    free: base,
  },
}

const problem = (kind: string, pinnedKind: string) =>
  kindPinProblem({
    key: 'game.board',
    env,
    kind,
    pin: '@acme/game.server@0.0.1',
    pinnedKind,
  })

describe('kindPinProblem', () => {
  it('allows what a kind lists, and anything when it lists nothing', () => {
    expect(problem('react-client', 'shared')).toBeUndefined()
    expect(problem('react-client', 'react-client')).toBeUndefined()
    expect(problem('node', 'shared')).toBeUndefined()
    expect(problem('free', 'node')).toBeUndefined()
  })

  it('says what a kind may pin, and where to move shared code', () => {
    expect(problem('react-client', 'node')).toBe(
      'game.board (react-client) pins @acme/game.server@0.0.1, a node block. react-client blocks may pin only react-client and shared blocks (@acme/env@1.0.0). Move what both need into a shared block.',
    )
    expect(problem('shared', 'node')).toBe(
      'game.board (shared) pins @acme/game.server@0.0.1, a node block. shared blocks may pin only shared blocks (@acme/env@1.0.0).',
    )
  })
})

describe('installDependency', () => {
  const day = 24 * 60 * 60 * 1000
  const now = new Date('2026-10-02T12:00:00Z')
  const at = (ms: number) => new Date(now.getTime() - ms).toISOString()

  // npm view, faked: left-pad 1.0.0 and 1.1.0 are old, 1.2.0 is an hour
  // old, and 2.0.0-beta.1 is a prerelease.
  const npm: Exec = async (command, args, opts) => {
    if (command !== 'npm') return realExec(command, args, opts)
    if (args[1] !== 'left-pad') {
      return { code: 1, stdout: '', stderr: 'npm error code E404' }
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        versions: ['1.0.0', '1.1.0', '1.2.0', '2.0.0-beta.1'],
        time: {
          '1.0.0': at(30 * day),
          '1.1.0': at(10 * day),
          '1.2.0': at(60 * 60 * 1000),
          '2.0.0-beta.1': at(5 * day),
        },
      }),
      stderr: '',
    }
  }

  const node = testEnv().kinds.node!
  const envs: Env[] = [
    {
      id: TEST_ENV_ID,
      kinds: {
        node: {
          ...node,
          mayPin: ['node', 'shared'],
          dev: { ...node.dev!, toolchain: { typescript: '7.0.2' } },
        },
        'react-client': {
          ...node,
          mayPin: ['react-client', 'shared'],
          dev: {
            ...node.dev!,
            peers: { react: '^19.3.0' },
            stories: {
              dir: 'stories',
              suffixes: ['.stories.tsx'],
              toolchain: { storybook: '10.6.1' },
            },
          },
        },
      },
    },
  ]

  async function setUp() {
    const universe = await makeUniverse({ scope: '@acme', libraries: ['game'] })
    const { workspace } = await initWorkspace({
      dir: await tempDir(),
      universe,
    })
    const create = async (block: string, kind = 'node') => {
      const { dir } = await createBlock({
        workspace,
        universe,
        envs,
        template: 'node',
        library: 'game',
        block,
      })
      const file = join(dir, 'package.json')
      const manifest = JSON.parse(await readFile(file, 'utf8'))
      await writeJson(file, { ...manifest, ashlar: { kind } })
      return file
    }
    const install = (
      spec: string,
      opts: { block?: string; dev?: boolean; registry?: FakeRegistry } = {},
    ) =>
      installDependency({
        workspace,
        universe,
        envs,
        exec: npm,
        registry: opts.registry ?? fakeRegistry({}),
        block: { library: 'game', block: opts.block ?? 'server' },
        spec,
        dev: opts.dev ?? false,
        now,
      })
    return { universe, workspace, create, install }
  }

  const deps = async (file: string) => JSON.parse(await readFile(file, 'utf8'))

  it('adds a caret on the newest stable version at least a day old', async () => {
    const { create, install } = await setUp()
    const file = await create('server')
    expect(await install('left-pad')).toEqual({
      name: 'left-pad',
      range: '^1.1.0',
      field: 'dependencies',
    })
    expect((await deps(file)).dependencies).toEqual({ 'left-pad': '^1.1.0' })
  })

  it('takes an exact version as it is, saying when it is too new for pnpm', async () => {
    const { create, install } = await setUp()
    await create('server')
    expect(await install('left-pad@1.2.0')).toEqual({
      name: 'left-pad',
      range: '1.2.0',
      field: 'dependencies',
      note: 'left-pad@1.2.0 was published less than a day ago, so pnpm may hold it back for now',
    })
    expect((await install('left-pad@~1.0.0')).range).toBe('^1.0.0')
  })

  it('moves a dependency to devDependencies, saying what it was', async () => {
    const { create, install } = await setUp()
    const file = await create('server')
    await install('left-pad@1.0.0')
    expect(await install('left-pad', { dev: true })).toEqual({
      name: 'left-pad',
      range: '^1.1.0',
      field: 'devDependencies',
      previous: '1.0.0',
    })
    const manifest = await deps(file)
    expect(manifest.dependencies).toBeUndefined()
    expect(manifest.devDependencies).toEqual({ 'left-pad': '^1.1.0' })
  })

  it.each([
    ['react', 'board', 'react-client blocks get react from their env'],
    ['typescript', 'server', "is part of @ashlar/env-test@1.0.0's toolchain"],
    ['storybook', 'board', "is part of @ashlar/env-test@1.0.0's toolchain"],
    ['nope', 'server', 'there is no package named nope'],
    ['left-pad@^9.0.0', 'server', 'no version of left-pad matches ^9.0.0'],
    ['Bad Name', 'server', 'is not an npm package name'],
    ['@acme/game.server', 'server', "can't depend on itself"],
  ])('refuses %s in %s', async (spec, block, why) => {
    const { create, install } = await setUp()
    await create('server')
    await create('board', 'react-client')
    await expect(install(spec, { block })).rejects.toThrow(why)
  })

  it('pins a block of the universe exactly, at the version ship will use', async () => {
    const { universe, create, install } = await setUp()
    const file = await create('server')
    await create('rules')
    await writeVersion(universe, 'game', 'util', '1.0.0')
    await writeVersion(universe, 'game', 'util', '1.1.0')
    await writeVersion(universe, 'game', 'draft', '1.0.0')
    // New in this workspace: its first version.
    expect((await install('@acme/game.rules')).range).toBe('0.0.1')
    // Only in the universe: its newest, which must be published.
    const registry = fakeRegistry({ '@acme/game.util': ['1.0.0', '1.1.0'] })
    expect((await install('@acme/game.util', { registry })).range).toBe('1.1.0')
    expect((await install('@acme/game.util@1.0.0', { registry })).range).toBe(
      '1.0.0',
    )
    await expect(install('@acme/game.draft')).rejects.toThrow(
      '@acme/game.draft@1.0.0 is not on http://fake.invalid/ yet',
    )
    await expect(install('@acme/game.util@^1.0.0')).rejects.toThrow(
      'so it is pinned at an exact version, not ^1.0.0',
    )
    expect((await deps(file)).dependencies).toEqual({
      '@acme/game.rules': '0.0.1',
      '@acme/game.util': '1.0.0',
    })
  })

  it("checks the pinned block's kind, except for a devDependency", async () => {
    const { create, install } = await setUp()
    await create('server')
    await create('board', 'react-client')
    await expect(
      install('@acme/game.server', { block: 'board' }),
    ).rejects.toThrow(
      'game.board (react-client) pins @acme/game.server@0.0.1, a node block.',
    )
    expect(
      (await install('@acme/game.server', { block: 'board', dev: true })).field,
    ).toBe('devDependencies')
  })
})
