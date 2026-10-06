import {
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Env, Kind } from '../../env/index.ts'
import type { BlockRef } from '../../identity/index.ts'
import { type Exec, realExec } from '../../exec/index.ts'
import { writeJson } from '../../files.ts'
import {
  copyBlockFiles,
  listBlockFiles,
  sameBlockFiles,
} from '../../library/index.ts'
import {
  fakeRegistry,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import type { Universe } from '../../universe/index.ts'
import {
  addBlocks,
  createBlock,
  initWorkspace,
  type Workspace,
} from '../../workspace/index.ts'
import {
  appLinkChanges,
  appPeerProblems,
  checkStoriesOutput,
  harnessRoot,
  linkApp,
  planHarness,
  prepareStories,
  runHarness,
  writeHarness,
} from '../index.ts'

// testEnv's node kind as three kinds with env-default's rules, each with a
// toolchain and an editor tsconfig, so what the harness merges shows.
function harnessEnv(): Env {
  const node = testEnv().kinds.node!
  const kind = (mayPin: string[], tool: string): Kind => ({
    ...node,
    mayPin,
    dev: {
      ...node.dev!,
      toolchain: { [tool]: '1.0.0' },
      files: ({ blockDir }) => ({
        'tsconfig.json': `{"include":["${blockDir}/src"]}\n`,
        'vitest.config.mjs': '// config\n',
      }),
    },
  })
  return {
    id: TEST_ENV_ID,
    kinds: {
      node: kind(['node', 'shared'], 'node-tool'),
      shared: kind(['shared'], 'shared-tool'),
      'react-client': kind(['react-client', 'shared'], 'react-tool'),
    },
  }
}

async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['game'] })
  const { workspace } = await initWorkspace({ dir: await tempDir(), universe })
  const envs = [harnessEnv()]
  return { universe, workspace, envs }
}

// A new workspace block of `kind`, with these fields in its package.json.
async function block(
  s: { universe: Universe; workspace: Workspace; envs: Env[] },
  name: string,
  kind: string,
  fields: Record<string, unknown> = {},
) {
  const { dir } = await createBlock({
    ...s,
    template: kind,
    library: 'game',
    block: name,
  })
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  await writeJson(file, { ...manifest, ...fields, ashlar: { kind } })
  return dir
}

// The settings every harness install pins on the command line.
const PINNED =
  '--config.auto-install-peers=true --config.exclude-links-from-lockfile=false --config.inject-workspace-packages=false --config.node-linker=isolated'

// pnpm, faked: records each install and makes the node_modules it would,
// and the lockfile, when there is none and the install isn't frozen. With
// `fail`, every install fails as a frozen one does on a stale lockfile.
function fakePnpm(
  plan: { packages: readonly { dir: string }[] },
  fake: { readonly fail?: boolean } = {},
) {
  const calls: string[] = []
  const exec: Exec = async (command, args, opts) => {
    if (command !== 'pnpm') return realExec(command, args, opts)
    calls.push(`${args.join(' ')} in ${opts.cwd}`)
    if (fake.fail) {
      return { code: 1, stdout: '', stderr: 'ERR_PNPM_OUTDATED_LOCKFILE' }
    }
    const lock = join(opts.cwd, 'pnpm-lock.yaml')
    if (
      !args.includes('--frozen-lockfile') &&
      (await readFile(lock).catch(() => undefined)) === undefined
    ) {
      await writeFile(lock, 'lockfileVersion: fake\n')
    }
    await mkdir(join(opts.cwd, 'node_modules'), { recursive: true })
    for (const p of plan.packages) {
      await mkdir(join(p.dir, 'node_modules'), { recursive: true })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { exec, calls }
}

describe('planHarness', () => {
  it('links the pins the isolated build would install from this workspace, and installs the rest', async () => {
    const s = await setUp()
    const { universe } = s
    await writeVersion(universe, 'game', 'base', '1.0.0')
    await writeVersion(universe, 'game', 'lib', '1.0.0')
    await writeVersion(universe, 'game', 'lib', '2.0.0')
    await writeVersion(universe, 'game', 'unpub', '1.0.0')
    const added = await addBlocks({
      workspace: s.workspace,
      universe,
      ref: { type: 'block', library: 'game', block: 'lib' },
    })
    const workspace = added.workspace
    const t = { ...s, workspace }
    await block(t, 'rules', 'node')
    await block(t, 'server', 'node', {
      dependencies: {
        'left-pad': '1.3.0',
        '@acme/game.rules': '0.0.1',
        '@acme/game.lib': '2.0.0',
        '@acme/game.base': '1.0.0',
      },
      devDependencies: { '@acme/game.unpub': '1.0.0' },
    })
    await block(t, 'other', 'node', {
      dependencies: { '@acme/game.lib': '1.0.0' },
    })

    const plan = await planHarness({
      workspace,
      universe,
      envs: s.envs,
      registry: fakeRegistry({
        '@acme/game.base': ['1.0.0'],
        '@acme/game.lib': ['1.0.0', '2.0.0'],
      }),
    })
    const server = plan.packages.find((p) => p.key === 'game.server')!
    expect(server.manifest).toEqual({
      name: '@acme/game.server',
      version: '0.0.0',
      private: true,
      type: 'module',
      exports: { '.': './src/index.ts' },
      dependencies: {
        '@acme/game.base': '1.0.0',
        '@acme/game.lib': 'workspace:*',
        '@acme/game.rules': 'workspace:*',
        'left-pad': '1.3.0',
      },
      devDependencies: { 'node-tool': '1.0.0' },
    })
    expect(server.linked).toEqual(['game.rules', 'game.lib'])
    expect(server.files['tsconfig.json']).toBe(
      '{"include":["../../../../blocks/game/server/src"]}\n',
    )
    // A workspace block pinned at another version than its base installs.
    const other = plan.packages.find((p) => p.key === 'game.other')!
    expect(other.manifest.dependencies).toEqual({ '@acme/game.lib': '1.0.0' })
    expect(plan.problems).toEqual([
      'game.server pins @acme/game.unpub@1.0.0, which http://fake.invalid/ does not have yet, so the harness leaves it out until `ash publish`',
    ])
    expect(plan.links).toEqual({
      '@acme/game.lib': 'link:.ashlar/harness/packages/game.lib',
      '@acme/game.other': 'link:.ashlar/harness/packages/game.other',
      '@acme/game.rules': 'link:.ashlar/harness/packages/game.rules',
      '@acme/game.server': 'link:.ashlar/harness/packages/game.server',
    })
    expect(plan.npmrc).toBe('@acme:registry=http://registry.invalid/\n')
  })

  it('reports a pin its kind does not allow without leaving it out', async () => {
    const s = await setUp()
    await block(s, 'server', 'node')
    await block(s, 'board', 'react-client', {
      dependencies: { '@acme/game.server': '0.0.1' },
    })
    const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
    expect(plan.problems).toEqual([])
    expect(plan.kindProblems).toEqual([
      'game.board (react-client) pins @acme/game.server@0.0.1, a node block. react-client blocks may pin only react-client and shared blocks (@ashlar/env-test@1.0.0). Move what both need into a shared block.',
    ])
    expect(
      plan.packages.find((p) => p.key === 'game.board')!.manifest.dependencies,
    ).toEqual({ '@acme/game.server': 'workspace:*' })
  })

  it('reports a block whose kind has no harness, and a broken manifest', async () => {
    const s = await setUp()
    const node = testEnv().kinds.node!
    const { dev: _dev, ...noDev } = node
    const envs = [{ id: TEST_ENV_ID, kinds: { node: noDev, shared: node } }]
    await createBlock({
      ...s,
      envs,
      template: 'node',
      library: 'game',
      block: 'old',
    })
    const broken = await block({ ...s, envs }, 'broken', 'shared')
    await writeFile(join(broken, 'package.json'), '{"name": "@acme/wrong"}')
    const plan = await planHarness({ ...s, envs, registry: fakeRegistry({}) })
    expect(plan.packages).toEqual([])
    expect(plan.problems).toEqual([
      expect.stringContaining('game.broken: '),
      `game.old: node blocks have no harness in ${TEST_ENV_ID}`,
    ])
  })

  it('refuses a block with its own node_modules directory', async () => {
    const s = await setUp()
    const dir = await block(s, 'rules', 'shared')
    await mkdir(join(dir, 'node_modules'))
    await expect(
      planHarness({ ...s, registry: fakeRegistry({}) }),
    ).rejects.toThrow('is a directory, where the harness keeps a link')
  })
})

describe('writeHarness', () => {
  it('writes the harness, links each block both ways, and installs once', async () => {
    const s = await setUp()
    const rules = await block(s, 'rules', 'shared')
    await block(s, 'server', 'node', {
      dependencies: { '@acme/game.rules': '0.0.1' },
    })
    const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
    const pnpm = fakePnpm(plan)
    expect(await writeHarness(plan, { ...s, exec: pnpm.exec })).toEqual({
      installed: true,
      lockChanged: true,
    })
    const root = harnessRoot(s.workspace)
    expect(pnpm.calls).toEqual([
      `install --ignore-scripts --config.confirm-modules-purge=false --no-frozen-lockfile ${PINNED} in ${root}`,
    ])

    const dev = join(root, 'packages', 'game.rules')
    expect(await realpath(join(dev, 'src'))).toBe(
      await realpath(join(rules, 'src')),
    )
    expect(await readlink(join(rules, 'node_modules'))).toBe(
      '../../../.ashlar/harness/packages/game.rules/node_modules',
    )
    expect(
      JSON.parse(await readFile(join(dev, 'package.json'), 'utf8')).name,
    ).toBe('@acme/game.rules')
    expect(await readFile(join(dev, 'vitest.config.mjs'), 'utf8')).toBe(
      '// config\n',
    )
    const read = (path: string) =>
      readFile(join(s.workspace.root, path), 'utf8')
    expect(await read('.ashlar/.gitignore')).toBe(
      'harness/*\n!harness/pnpm-lock.yaml\n',
    )
    expect(await read('.ashlar/harness/package.json')).toBe(
      '{\n  "private": true\n}\n',
    )
    expect(await read('blocks/.gitignore')).toBe(
      'node_modules\ntsconfig.json\n',
    )
    expect(JSON.parse(await read('blocks/tsconfig.json'))).toEqual({
      files: [],
      references: [
        { path: '../.ashlar/harness/packages/game.rules/tsconfig.json' },
        { path: '../.ashlar/harness/packages/game.server/tsconfig.json' },
      ],
    })
    expect(await read('.ashlar/harness/pnpm-workspace.yaml')).toBe(
      'packages:\n  - packages/*\nnodeLinker: isolated\n',
    )

    // The link is not a block file, so the block is unchanged.
    expect(await listBlockFiles(rules)).toEqual([
      'package.json',
      'src/__tests__/index.test.ts',
      'src/index.ts',
    ])
    const copy = join(await tempDir(), 'rules')
    await copyBlockFiles(rules, copy)
    expect(await sameBlockFiles(rules, copy)).toBe(true)

    // Nothing changed, so nothing installs.
    const again = await planHarness({ ...s, registry: fakeRegistry({}) })
    expect(await writeHarness(again, { ...s, exec: pnpm.exec })).toEqual({
      installed: false,
      lockChanged: false,
    })
    expect(pnpm.calls).toHaveLength(1)
  })

  it('installs again when only the lockfile changed, as a pull brings it', async () => {
    const s = await setUp()
    await block(s, 'rules', 'shared')
    const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
    const pnpm = fakePnpm(plan)
    await writeHarness(plan, { ...s, exec: pnpm.exec })
    const lock = join(harnessRoot(s.workspace), 'pnpm-lock.yaml')
    await writeFile(lock, 'lockfileVersion: pulled\n')
    expect(await writeHarness(plan, { ...s, exec: pnpm.exec })).toEqual({
      installed: true,
      lockChanged: false,
    })
    // The lockfile is hashed after the install, so the next run is quiet.
    expect(await writeHarness(plan, { ...s, exec: pnpm.exec })).toEqual({
      installed: false,
      lockChanged: false,
    })
    expect(pnpm.calls).toHaveLength(2)
  })

  it('installs frozen only from a lockfile, and says what to do when it is stale', async () => {
    const s = await setUp()
    await block(s, 'rules', 'shared')
    const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
    const pnpm = fakePnpm(plan)
    await expect(
      writeHarness(plan, { ...s, exec: pnpm.exec, frozen: true }),
    ).rejects.toThrow(
      '.ashlar/harness/pnpm-lock.yaml is missing, and a frozen install needs it. Run `ash init` in the workspace the blocks were made in, and commit .ashlar/harness/pnpm-lock.yaml.',
    )
    expect(pnpm.calls).toEqual([])

    const root = harnessRoot(s.workspace)
    await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: fake\n')
    expect(
      await writeHarness(plan, { ...s, exec: pnpm.exec, frozen: true }),
    ).toEqual({ installed: true, lockChanged: false })
    expect(pnpm.calls).toEqual([
      `install --ignore-scripts --config.confirm-modules-purge=false --frozen-lockfile ${PINNED} in ${root}`,
    ])

    await rm(join(root, 'state.json'))
    const stale = fakePnpm(plan, { fail: true })
    await expect(
      writeHarness(plan, { ...s, exec: stale.exec, frozen: true }),
    ).rejects.toThrow(
      /ERR_PNPM_OUTDATED_LOCKFILE\n\.ashlar\/harness\/pnpm-lock\.yaml doesn't match the blocks\. If their dependencies changed, run `ash init` and commit/,
    )
  })

  it("runs pnpm at the app's version, when the app names one", async () => {
    const s = await setUp()
    await block(s, 'rules', 'shared')
    const app = join(s.workspace.root, 'package.json')
    const harnessManifest = async () => {
      const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
      await writeHarness(plan, { ...s, exec: fakePnpm(plan).exec })
      return JSON.parse(
        await readFile(join(harnessRoot(s.workspace), 'package.json'), 'utf8'),
      )
    }
    await writeJson(app, { name: 'game', packageManager: 'pnpm@11.20.0' })
    expect(await harnessManifest()).toEqual({
      private: true,
      packageManager: 'pnpm@11.20.0',
    })
    await writeJson(app, { name: 'game', packageManager: 'yarn@4.0.0' })
    expect(await harnessManifest()).toEqual({ private: true })
  })

  it('installs again when what decides the install changes, and drops a removed block', async () => {
    const s = await setUp()
    await block(s, 'rules', 'shared')
    const server = await block(s, 'server', 'node')
    const first = await planHarness({ ...s, registry: fakeRegistry({}) })
    const pnpm = fakePnpm(first)
    await writeHarness(first, { ...s, exec: pnpm.exec })

    await rm(server, { recursive: true })
    const rules = join(
      s.workspace.root,
      'blocks',
      'game',
      'rules',
      'package.json',
    )
    const manifest = JSON.parse(await readFile(rules, 'utf8'))
    await writeJson(rules, {
      ...manifest,
      dependencies: { 'left-pad': '1.3.0' },
    })
    const second = await planHarness({ ...s, registry: fakeRegistry({}) })
    expect(
      await writeHarness(second, { ...s, exec: fakePnpm(second).exec }),
    ).toEqual({ installed: true, lockChanged: false })
    await expect(
      readFile(
        join(
          harnessRoot(s.workspace),
          'packages',
          'game.server',
          'package.json',
        ),
      ),
    ).rejects.toThrow()
  })

  it('installs for real with pnpm, linking one block into another', async () => {
    // testEnv installs no tools, so this needs no network.
    const s = { ...(await setUp()), envs: [testEnv()] }
    const rules = await block(s, 'rules', 'node')
    const server = await block(s, 'server', 'node', {
      dependencies: { '@acme/game.rules': '0.0.1' },
    })
    const plan = await planHarness({ ...s, registry: fakeRegistry({}) })
    expect(await writeHarness(plan, { ...s, exec: realExec })).toEqual({
      installed: true,
      lockChanged: true,
    })
    // From the server block's own directory, the rules package is the
    // rules block's source.
    const resolved = () =>
      realpath(
        join(server, 'node_modules', '@acme', 'game.rules', 'src', 'index.ts'),
      )
    expect(await resolved()).toBe(
      await realpath(join(rules, 'src', 'index.ts')),
    )

    // A fresh checkout in CI: the committed lockfile and nothing installed.
    // pnpm config in the environment can't change what it records.
    const root = harnessRoot(s.workspace)
    await rm(join(root, 'node_modules'), { recursive: true })
    await rm(join(root, 'state.json'))
    vi.stubEnv('CI', 'true')
    vi.stubEnv('pnpm_config_auto_install_peers', 'false')
    try {
      expect(
        await writeHarness(plan, { ...s, exec: realExec, frozen: true }),
      ).toEqual({ installed: true, lockChanged: false })
      expect(await resolved()).toBe(
        await realpath(join(rules, 'src', 'index.ts')),
      )

      // The server stops pinning the rules without the lockfile following.
      const manifest = join(server, 'package.json')
      const { dependencies: _gone, ...rest } = JSON.parse(
        await readFile(manifest, 'utf8'),
      )
      await writeJson(manifest, rest)
      const changed = await planHarness({ ...s, registry: fakeRegistry({}) })
      await expect(
        writeHarness(changed, { ...s, exec: realExec, frozen: true }),
      ).rejects.toThrow("doesn't match the blocks")
    } finally {
      vi.unstubAllEnvs()
    }
  }, 120_000)
})

describe('linkApp', () => {
  it('adds and removes only its own links, and writes only on a change', async () => {
    const s = await setUp()
    expect(await linkApp(s.workspace, {})).toBeUndefined()
    const file = join(s.workspace.root, 'package.json')
    await writeJson(file, {
      name: 'game',
      dependencies: {
        react: '19.3.0',
        '@acme/game.old': 'link:.ashlar/harness/packages/game.old',
        '@acme/game.mine': '1.0.0',
      },
    })
    const links = {
      '@acme/game.rules': 'link:.ashlar/harness/packages/game.rules',
      '@acme/game.mine': 'link:.ashlar/harness/packages/game.mine',
    }
    expect(await linkApp(s.workspace, links)).toEqual({
      added: ['@acme/game.rules'],
      removed: ['@acme/game.old'],
      kept: ['@acme/game.mine'],
    })
    const written = await readFile(file, 'utf8')
    expect(JSON.parse(written)).toEqual({
      name: 'game',
      dependencies: {
        '@acme/game.mine': '1.0.0',
        '@acme/game.rules': 'link:.ashlar/harness/packages/game.rules',
        react: '19.3.0',
      },
    })
    expect(await linkApp(s.workspace, links)).toEqual({
      added: [],
      removed: [],
      kept: ['@acme/game.mine'],
    })
    expect(await readFile(file, 'utf8')).toBe(written)
  })

  it('works out the changes without writing', () => {
    const links = {
      '@acme/game.rules': 'link:.ashlar/harness/packages/game.rules',
    }
    expect(appLinkChanges(undefined, links)).toEqual({
      added: ['@acme/game.rules'],
      removed: [],
      kept: [],
      next: links,
    })
    expect(
      appLinkChanges(
        { zod: '^4.0.0', '@acme/game.rules': links['@acme/game.rules'] },
        links,
      ),
    ).toEqual({
      added: [],
      removed: [],
      kept: [],
      next: { '@acme/game.rules': links['@acme/game.rules'], zod: '^4.0.0' },
    })
  })
})

describe('appPeerProblems', () => {
  it('warns when the app declares a peer the blocks were not built for', async () => {
    const s = await setUp()
    const node = testEnv().kinds.node!
    const envs: Env[] = [
      {
        id: TEST_ENV_ID,
        kinds: {
          'react-client': {
            ...node,
            dev: { ...node.dev!, peers: { react: '^19.3.0' } },
          },
        },
      },
    ]
    await block({ ...s, envs }, 'board', 'react-client')
    const plan = await planHarness({ ...s, envs, registry: fakeRegistry({}) })
    const file = join(s.workspace.root, 'package.json')
    await writeJson(file, { dependencies: { react: '^18.2.0' } })
    expect(await appPeerProblems(s.workspace, plan, envs)).toEqual([
      'the app depends on react ^18.2.0, but react-client blocks are built for react ^19.3.0; use a version both allow, so the app has one react',
    ])
    await writeJson(file, { dependencies: { react: '19.3.0' } })
    expect(await appPeerProblems(s.workspace, plan, envs)).toEqual([])
  })
})

describe('runHarness', () => {
  // pnpm, faked: makes node_modules for whatever dev packages exist.
  const installs: Exec = async (command, args, opts) => {
    if (command !== 'pnpm') return realExec(command, args, opts)
    await mkdir(join(opts.cwd, 'node_modules'), { recursive: true })
    for (const entry of await readdir(join(opts.cwd, 'packages'))) {
      await mkdir(join(opts.cwd, 'packages', entry, 'node_modules'), {
        recursive: true,
      })
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  async function game(fail?: string) {
    const seen: string[] = []
    const s = {
      ...(await setUp()),
      envs: [
        testEnv({
          seen,
          fail: (_step, label) => (label === fail ? '1 failed' : undefined),
        }),
      ],
    }
    await block(s, 'rules', 'node')
    await block(s, 'server', 'node', {
      dependencies: { '@acme/game.rules': '0.0.1' },
    })
    await block(s, 'other', 'node')
    const run = (select: BlockRef[] = []) =>
      runHarness({
        ...s,
        registry: fakeRegistry({}),
        exec: installs,
        select,
        steps: 'test',
        onEvent: () => {},
      })
    return { seen, run }
  }

  it('runs the named blocks and the ones that link them, dependencies first', async () => {
    const { seen, run } = await game()
    const result = await run([
      { type: 'block', library: 'game', block: 'rules' },
    ])
    expect(result.ran.map((p) => p.key)).toEqual(['game.rules', 'game.server'])
    expect(seen).toEqual([
      'dev test @acme/game.rules@0.0.0',
      'dev test @acme/game.server@0.0.0',
    ])
    expect(result.failures).toEqual([])
  })

  it('runs every block with none named, and collects each failure', async () => {
    const { seen, run } = await game('@acme/game.rules@0.0.0')
    const result = await run()
    expect(result.ran.map((p) => p.key)).toEqual([
      'game.other',
      'game.rules',
      'game.server',
    ])
    expect(seen).toHaveLength(3)
    expect(result.failures).toEqual([
      '@acme/game.rules@0.0.0: test failed: 1 failed',
    ])
  })

  it('refuses to run while a block pins a kind it may not', async () => {
    const s = await setUp()
    await block(s, 'server', 'node')
    await block(s, 'board', 'react-client', {
      dependencies: { '@acme/game.server': '0.0.1' },
    })
    await expect(
      runHarness({
        ...s,
        registry: fakeRegistry({}),
        exec: installs,
        steps: 'test',
        onEvent: () => {},
      }),
    ).rejects.toThrow('game.board (react-client) pins @acme/game.server@0.0.1')
  })
})

// A workspace on testEnv with stories: board has one, cell has none.
async function stories() {
  const s = { ...(await setUp()), envs: [testEnv({ stories: true })] }
  const board = await block(s, 'board', 'node')
  await mkdir(join(board, 'stories'), { recursive: true })
  await writeFile(join(board, 'stories', 'board.stories.tsx'), '// stories\n')
  await writeFile(join(board, 'stories', 'notes.md'), 'not a story\n')
  await block(s, 'cell', 'node')
  const plan = () => planHarness({ ...s, registry: fakeRegistry({}) })
  return { ...s, board, plan }
}

describe('the preview', () => {
  it('previews the blocks with stories, naming those with none', async () => {
    const { plan } = await stories()
    const { preview } = await plan()
    expect(preview).toMatchObject({
      envId: TEST_ENV_ID,
      name: 'Preview',
      blocks: ['game.board'],
      without: [
        {
          key: 'game.cell',
          add: 'blocks/game/cell/stories/<name>.stories.tsx',
        },
      ],
      manifest: { private: true, type: 'module', devDependencies: {} },
    })
    expect(JSON.parse(preview!.files['preview.json']!)).toEqual({
      blocks: [
        {
          key: 'game.board',
          dir: '../../../blocks/game/board/stories',
          suffixes: ['.stories.tsx'],
        },
      ],
      reads: ['..', '../../../blocks', '../../..'],
    })
  })

  it("uses the app's config only when there is an app, and the workspace's preview file", async () => {
    const { workspace, plan } = await stories()
    await writeFile(join(workspace.root, 'app.config.js'), '')
    await writeFile(join(workspace.root, 'stories.preview.tsx'), '')
    const ctx = async () =>
      JSON.parse((await plan()).preview!.files['preview.json']!)
    expect(await ctx()).toMatchObject({
      previewFile: '../../../stories.preview.tsx',
    })
    expect((await ctx()).appConfig).toBeUndefined()
    await writeFile(join(workspace.root, 'package.json'), '{"name":"game"}\n')
    expect((await ctx()).appConfig).toBe('../../../app.config.js')
  })

  it('writes the preview as a member of the harness, and removes it with the last story kind', async () => {
    const s = await stories()
    const first = await s.plan()
    await writeHarness(first, { ...s, exec: fakePnpm(first).exec })
    const root = harnessRoot(s.workspace)
    const read = (path: string) => readFile(join(root, path), 'utf8')
    expect(await read('pnpm-workspace.yaml')).toBe(
      'packages:\n  - packages/*\n  - preview\nnodeLinker: isolated\n',
    )
    expect(JSON.parse(await read('preview/package.json'))).toEqual({
      private: true,
      type: 'module',
      devDependencies: {},
    })
    expect(await read('preview/preview.json')).toBe(
      first.preview!.files['preview.json'],
    )

    // The same workspace on an env whose kinds keep no stories.
    const second = await planHarness({
      ...s,
      envs: [testEnv()],
      registry: fakeRegistry({}),
    })
    expect(second.preview).toBeUndefined()
    await writeHarness(second, { ...s, exec: fakePnpm(second).exec })
    expect(await read('pnpm-workspace.yaml')).toBe(
      'packages:\n  - packages/*\nnodeLinker: isolated\n',
    )
    await expect(read('preview/package.json')).rejects.toThrow()
  })

  it('reports an env that offers no preview for kinds that keep stories', async () => {
    const s = await stories()
    const { preview: _preview, ...env } = testEnv({ stories: true })
    const plan = await planHarness({
      ...s,
      envs: [env],
      registry: fakeRegistry({}),
    })
    expect(plan.preview).toBeUndefined()
    expect(plan.problems).toEqual([
      `${TEST_ENV_ID} offers no way to preview stories, so the workspace has none`,
    ])
  })
})

describe('prepareStories', () => {
  it('writes the harness and says what to run, building or serving', async () => {
    const { workspace, ...s } = await stories()
    const pnpm = fakePnpm(await s.plan())
    const opts = {
      ...s,
      workspace,
      registry: fakeRegistry({}),
      exec: pnpm.exec,
    }
    const dir = join(harnessRoot(workspace), 'preview')
    const serve = await prepareStories({
      ...opts,
      mode: { type: 'serve', port: 6006, interactive: false },
    })
    expect(serve.installed).toBe(true)
    expect(serve.run).toEqual({
      name: 'Preview',
      command: join(dir, 'node_modules/.bin/preview'),
      args: ['serve', '--port=6006', '--ci'],
      cwd: dir,
    })
    const outDir = join(await tempDir(), 'out')
    const build = await prepareStories({
      ...opts,
      mode: { type: 'build', outDir },
    })
    expect(build.installed).toBe(false)
    expect(build.run?.args).toEqual(['build', outDir])
  })

  it('says nothing to run while no block has a story, and leaves the app alone', async () => {
    const s = await stories()
    await rm(join(s.board, 'stories'), { recursive: true })
    await writeFile(join(s.workspace.root, 'package.json'), '{"name":"game"}\n')
    const pnpm = fakePnpm(await s.plan())
    const { plan, run } = await prepareStories({
      ...s,
      registry: fakeRegistry({}),
      exec: pnpm.exec,
      mode: { type: 'serve', interactive: true },
    })
    expect(run).toBeUndefined()
    expect(plan.preview?.without.map((b) => b.key)).toEqual([
      'game.board',
      'game.cell',
    ])
    expect(await readFile(join(s.workspace.root, 'package.json'), 'utf8')).toBe(
      '{"name":"game"}\n',
    )
  })

  it('checks the output directory before writing anything', async () => {
    const s = await stories()
    await expect(
      prepareStories({
        ...s,
        registry: fakeRegistry({}),
        exec: fakePnpm(await s.plan()).exec,
        mode: { type: 'build', outDir: s.workspace.root },
      }),
    ).rejects.toThrow('holds the workspace')
    await expect(readdir(harnessRoot(s.workspace))).rejects.toThrow()
  })
})

describe('checkStoriesOutput', () => {
  async function check(
    outDir: (s: Awaited<ReturnType<typeof setUp>>) => string,
  ) {
    const s = await setUp()
    return checkStoriesOutput(outDir(s), { ...s, output: ['index.json'] })
  }

  it('takes a new directory, an empty one, and an earlier build', async () => {
    const parent = await tempDir()
    await expect(
      check(() => join(parent, 'new', 'out')),
    ).resolves.toBeUndefined()
    await expect(check(() => parent)).resolves.toBeUndefined()
    await writeFile(join(parent, 'index.json'), '{}\n')
    await writeFile(join(parent, 'other.js'), '')
    await expect(check(() => parent)).resolves.toBeUndefined()
  })

  it('refuses a directory holding anything else, and a file', async () => {
    const parent = await tempDir()
    await writeFile(join(parent, 'notes.md'), '')
    await expect(check(() => parent)).rejects.toThrow(
      "holds files that aren't an earlier build",
    )
    await expect(check(() => join(parent, 'notes.md'))).rejects.toThrow(
      'is a file',
    )
  })

  it('refuses the workspace, what holds it, and what is in its blocks, its .ashlar/, or the universe', async () => {
    await expect(check(({ workspace }) => workspace.root)).rejects.toThrow(
      'holds the workspace',
    )
    await expect(
      check(({ workspace }) => join(workspace.root, '..')),
    ).rejects.toThrow('holds the workspace')
    await expect(
      check(({ workspace }) => join(workspace.root, 'blocks', 'out')),
    ).rejects.toThrow('is in the blocks')
    await expect(
      check(({ workspace }) => join(workspace.root, '.ashlar', 'out')),
    ).rejects.toThrow("is in the workspace's .ashlar/")
    await expect(
      check(({ universe }) => join(universe.root, 'game')),
    ).rejects.toThrow('is in the universe')
    await expect(
      check(({ universe }) => join(universe.root, '..')),
    ).rejects.toThrow('holds the universe')
    // Beside the blocks, in the workspace, is fine.
    await expect(
      check(({ workspace }) => join(workspace.root, 'storybook-static')),
    ).resolves.toBeUndefined()
  })
})
