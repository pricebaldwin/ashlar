import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../env/index.ts'
import { realExec } from '../../exec/index.ts'
import {
  type BlockRef,
  type Bump,
  parseBlockRef,
} from '../../identity/index.ts'
import { copyBlockFiles } from '../../library/index.ts'
import {
  fakeRegistry,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import {
  addBlocks,
  createBlock,
  initWorkspace,
  recordBases,
  type Workspace,
} from '../../workspace/index.ts'
import { planShip } from '../index.ts'

async function setUp(libraries = ['smoke']) {
  const universe = await makeUniverse({ scope: '@acme', libraries })
  const { workspace } = await initWorkspace({ dir: await tempDir(), universe })
  const envs: Env[] = [testEnv()]
  const create = (library: string, block: string) =>
    createBlock({ workspace, universe, envs, template: 'node', library, block })
  return { universe, workspace, envs, create }
}

async function editManifest(dir: string, change: Record<string, unknown>) {
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...manifest, ...change }))
}

describe('planShip', () => {
  it('plans a new block at its first version, recording its env', async () => {
    const { universe, workspace, envs, create } = await setUp()
    await create('smoke', 'hello')
    const plan = await planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    expect(plan.unchanged).toEqual([])
    expect(plan.items).toHaveLength(1)
    const [item] = plan.items
    expect(item).toMatchObject({
      key: 'smoke.hello',
      label: '@acme/smoke.hello@0.0.1',
      version: '0.0.1',
      envId: TEST_ENV_ID,
      kind: 'node',
      source: join(workspace.root, 'blocks', 'smoke', 'hello'),
      target: join(universe.root, 'smoke', 'hello', '0.0.1'),
    })
    expect(item!.manifest).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.1',
      type: 'module',
      ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
    })
  })

  it.each([
    ['minor', '0.1.0'],
    ['major', '1.0.0'],
  ] as const)('gives a new block %s as its first version', async (bump, v) => {
    const { universe, workspace, envs, create } = await setUp()
    await create('smoke', 'hello')
    const plan = await planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump,
    })
    expect(plan.items[0]!.version).toBe(v)
  })

  it('keeps the rest of the manifest and replaces a stale builtWith', async () => {
    const { universe, workspace, create } = await setUp()
    const { dir } = await create('smoke', 'hello')
    await editManifest(dir, {
      description: 'says hello',
      dependencies: { 'left-pad': '1.3.0' },
      ashlar: { kind: 'node', env: '@acme/env@2.0.0', builtWith: 'old@1.0.0' },
    })
    const envs = [testEnv(), { ...testEnv(), id: '@acme/env@2.0.0' }]
    const plan = await planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    expect(plan.items[0]!.manifest).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.1',
      type: 'module',
      description: 'says hello',
      dependencies: { 'left-pad': '1.3.0' },
      ashlar: {
        kind: 'node',
        env: '@acme/env@2.0.0',
        builtWith: '@acme/env@2.0.0',
      },
    })
  })

  describe('selection', () => {
    async function selected(select: readonly string[]) {
      const { universe, workspace, envs, create } = await setUp(['smoke', 'ui'])
      await create('smoke', 'hello')
      await create('smoke', 'world')
      await create('ui', 'button')
      const refs: BlockRef[] = select.map((s) => parseBlockRef(s, '@acme'))
      const plan = await planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
        select: refs,
      })
      return plan.items.map((i) => i.key)
    }

    it('ships every block by default', async () => {
      expect(await selected([])).toEqual([
        'smoke.hello',
        'smoke.world',
        'ui.button',
      ])
    })

    it('ships named blocks and whole libraries', async () => {
      expect(await selected(['ui.button'])).toEqual(['ui.button'])
      expect(await selected(['smoke', 'smoke.hello'])).toEqual([
        'smoke.hello',
        'smoke.world',
      ])
    })

    it.each([
      ['ui.card', 'ui.card is not in this workspace'],
      ['data', 'this workspace has no blocks from library data'],
      ['ui.button@1.0.0', 'ship assigns versions, so leave off @1.0.0'],
    ])('refuses %s', async (ref, why) => {
      await expect(selected([ref])).rejects.toThrow(why)
    })
  })

  describe('blocks with a base', () => {
    // A workspace block shipped as `version`, the way ship leaves it: the
    // version directory and the workspace copy match.
    async function shipped(
      s: Awaited<ReturnType<typeof setUp>>,
      block: string,
      version: string,
      manifest: Record<string, unknown> = {},
    ) {
      const { dir } = await s.create('smoke', block)
      await editManifest(dir, {
        version,
        ...manifest,
        ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
      })
      await copyBlockFiles(dir, join(s.universe.root, 'smoke', block, version))
      return dir
    }

    async function shippedHello(version = '1.0.0') {
      const s = await setUp()
      const dir = await shipped(s, 'hello', version)
      const workspace: Workspace = await recordBases(s.workspace, {
        'smoke.hello': version,
      })
      const plan = (bump: Bump = 'patch') =>
        planShip({
          workspace,
          universe: s.universe,
          envs: s.envs,
          exec: realExec,
          registry: fakeRegistry({}),
          bump,
        })
      const change = () =>
        writeFile(join(dir, 'src', 'index.ts'), 'export const changed = 1\n')
      return { ...s, dir, plan, change }
    }

    it('skips a block that matches its base', async () => {
      const { plan } = await shippedHello()
      expect(await plan()).toMatchObject({
        items: [],
        unchanged: ['smoke.hello'],
      })
    })

    it('plans a change made on the newest version as a bump from it', async () => {
      const { universe, plan, change } = await shippedHello()
      await change()
      const { items, unchanged } = await plan()
      expect(unchanged).toEqual([])
      const target = join(universe.root, 'smoke', 'hello', '1.0.1')
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        key: 'smoke.hello',
        label: '@acme/smoke.hello@1.0.1',
        version: '1.0.1',
        base: '1.0.0',
        target,
        created: target,
      })
      expect(items[0]!.manifest).toEqual({
        name: '@acme/smoke.hello',
        version: '1.0.1',
        type: 'module',
        ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
      })
    })

    it.each([
      ['minor', '1.1.0'],
      ['major', '2.0.0'],
    ] as const)('bumps a changed block %s', async (bump, version) => {
      const { plan, change } = await shippedHello()
      await change()
      expect((await plan(bump)).items[0]!.version).toBe(version)
    })

    describe('a change made on an older version', () => {
      const lines = (...l: string[]) => `${l.join('\n')}\n`
      // hello's 1.0.0 in the workspace, then 1.0.1 in the universe, which
      // changed the last line of src/index.ts.
      async function behindHello(tip: Record<string, unknown> = {}) {
        const s = await shippedHello()
        const index = join(s.dir, 'src', 'index.ts')
        const original = lines('a', 'b', 'c', 'd', 'e')
        await writeFile(index, original)
        await writeFile(
          join(s.universe.root, 'smoke', 'hello', '1.0.0', 'src', 'index.ts'),
          original,
        )
        await writeVersion(s.universe, 'smoke', 'hello', '1.0.1', {
          manifest: tip,
          files: {
            'src/index.ts': lines('a', 'b', 'c', 'd', 'E'),
            'src/__tests__/index.test.ts': '// tests @acme/smoke.hello\n',
          },
        })
        const edit = (...l: string[]) => writeFile(index, lines(...l))
        return { ...s, index, edit }
      }

      it('merges onto the newest version and bumps from it', async () => {
        const { universe, plan, edit } = await behindHello()
        await edit('A', 'b', 'c', 'd', 'e')
        const { items, conflicts, caughtUp } = await plan()
        expect(conflicts).toEqual([])
        expect(caughtUp).toEqual([])
        expect(items).toHaveLength(1)
        const [item] = items
        expect(item).toMatchObject({
          label: '@acme/smoke.hello@1.0.2',
          base: '1.0.0',
          target: join(universe.root, 'smoke', 'hello', '1.0.2'),
        })
        expect(item!.merged!.onto).toBe('1.0.1')
        expect(item!.merged!.result.files.get('src/index.ts')!.toString()).toBe(
          lines('A', 'b', 'c', 'd', 'E'),
        )
        expect(item!.manifest.version).toBe('1.0.2')
        expect(item!.envFrom).toBeUndefined()
      })

      it('hands back a merge that conflicts, planning nothing', async () => {
        const { plan, edit } = await behindHello()
        await edit('a', 'b', 'c', 'd', 'x')
        const { items, conflicts } = await plan()
        expect(items).toEqual([])
        expect(conflicts.map((m) => [m.key, m.from, m.onto])).toEqual([
          ['smoke.hello', '1.0.0', '1.0.1'],
        ])
        expect(conflicts[0]!.result.conflicts).toEqual(['src/index.ts'])
      })

      it('ships nothing for a change the newest version already has', async () => {
        const { plan, edit } = await behindHello()
        await edit('a', 'b', 'c', 'd', 'E')
        const { items, caughtUp } = await plan()
        expect(items).toEqual([])
        expect(caughtUp.map((m) => [m.key, m.onto])).toEqual([
          ['smoke.hello', '1.0.1'],
        ])
      })

      it('notes an unchanged block whose base is behind', async () => {
        const { plan } = await behindHello()
        expect(await plan()).toMatchObject({
          items: [],
          unchanged: ['smoke.hello'],
          behind: [{ key: 'smoke.hello', base: '1.0.0', newest: '1.0.1' }],
        })
      })

      it('says when the block moves to another env', async () => {
        const { plan, edit } = await behindHello({
          ashlar: { builtWith: '@acme/env-old@1.0.0' },
        })
        await edit('A', 'b', 'c', 'd', 'e')
        expect((await plan()).items[0]!.envFrom).toBe('@acme/env-old@1.0.0')
      })

      it('cascades from the newest version it merged onto, not the base', async () => {
        const { universe, plan, edit } = await behindHello()
        await writeVersion(universe, 'smoke', 'card', '1.0.0', {
          manifest: { dependencies: { '@acme/smoke.hello': '1.0.0' } },
        })
        await writeVersion(universe, 'smoke', 'page', '1.0.0', {
          manifest: { dependencies: { '@acme/smoke.hello': '1.0.1' } },
        })
        await edit('A', 'b', 'c', 'd', 'e')
        const { items, stayPut } = await plan()
        expect(items.map((i) => i.label)).toEqual([
          '@acme/smoke.hello@1.0.2',
          '@acme/smoke.page@1.0.1',
        ])
        expect(items[1]!.manifest.dependencies).toEqual({
          '@acme/smoke.hello': '1.0.2',
        })
        expect(stayPut).toEqual([
          {
            label: '@acme/smoke.card@1.0.0',
            pins: ['@acme/smoke.hello@1.0.0'],
          },
        ])
      })
    })

    it('refuses a change to a block with only prereleases', async () => {
      const { plan, change } = await shippedHello('1.0.0-rc.1')
      await change()
      await expect(plan()).rejects.toThrow(
        "smoke.hello has only prereleases, so a change to it can't ship yet",
      )
    })

    it('gives each block that depends on a change a new version, pinned to it', async () => {
      const { universe, plan, change } = await shippedHello()
      const card = await writeVersion(universe, 'smoke', 'card', '1.0.0', {
        manifest: {
          dependencies: { '@acme/smoke.hello': '1.0.0', zod: '^4.0.0' },
        },
        files: { 'src/index.ts': '// card\n' },
      })
      await change()
      const { items } = await plan()
      expect(items.map((i) => i.label)).toEqual([
        '@acme/smoke.hello@1.0.1',
        '@acme/smoke.card@1.0.1',
      ])
      const target = join(universe.root, 'smoke', 'card', '1.0.1')
      expect(items[1]).toMatchObject({
        key: 'smoke.card',
        base: '1.0.0',
        source: card,
        target,
        created: target,
        envId: TEST_ENV_ID,
        cascade: {},
        moved: ['@acme/smoke.hello@1.0.1'],
      })
      expect(items[1]!.manifest).toEqual({
        name: '@acme/smoke.card',
        version: '1.0.1',
        dependencies: { '@acme/smoke.hello': '1.0.1', zod: '^4.0.0' },
        ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
      })
    })

    it('follows a chain across libraries, and a diamond once', async () => {
      const s = await setUp(['smoke', 'app'])
      const dir = await shipped(s, 'hello', '1.0.0')
      const workspace = await recordBases(s.workspace, {
        'smoke.hello': '1.0.0',
      })
      const pin = (deps: Record<string, string>) => ({
        manifest: { dependencies: deps },
      })
      await writeVersion(
        s.universe,
        'smoke',
        'card',
        '1.0.0',
        pin({ '@acme/smoke.hello': '1.0.0' }),
      )
      await writeVersion(
        s.universe,
        'smoke',
        'badge',
        '2.0.0',
        pin({ '@acme/smoke.hello': '1.0.0' }),
      )
      await writeVersion(
        s.universe,
        'app',
        'page',
        '1.0.0',
        pin({ '@acme/smoke.card': '1.0.0', '@acme/smoke.badge': '2.0.0' }),
      )
      await writeFile(join(dir, 'src', 'index.ts'), 'export const x = 1\n')
      const { items } = await planShip({
        workspace,
        universe: s.universe,
        envs: s.envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'minor',
      })
      expect(items.map((i) => i.label)).toEqual([
        '@acme/smoke.hello@1.1.0',
        '@acme/smoke.badge@2.0.1',
        '@acme/smoke.card@1.0.1',
        '@acme/app.page@1.0.1',
      ])
      expect(items[3]!.manifest.dependencies).toEqual({
        '@acme/smoke.card': '1.0.1',
        '@acme/smoke.badge': '2.0.1',
      })
    })

    it('keeps the env a dependent was built with, and needs this ash to know it', async () => {
      const { universe, workspace, plan, change } = await shippedHello()
      await writeVersion(universe, 'smoke', 'card', '1.0.0', {
        manifest: {
          dependencies: { '@acme/smoke.hello': '1.0.0' },
          ashlar: { builtWith: '@acme/env-old@1.0.0' },
        },
      })
      await change()
      await expect(plan()).rejects.toThrow(
        'env @acme/env-old@1.0.0 is not available',
      )
      const old = { ...testEnv(), id: '@acme/env-old@1.0.0' }
      const { items } = await planShip({
        workspace: await recordBases(workspace, { 'smoke.hello': '1.0.0' }),
        universe,
        envs: [testEnv(), old],
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      })
      expect(items[1]!.envId).toBe('@acme/env-old@1.0.0')
      expect(items[1]!.manifest.ashlar.builtWith).toBe('@acme/env-old@1.0.0')
    })

    it('refuses a change that makes a cycle with a block that depends on it', async () => {
      const { universe, dir, plan } = await shippedHello()
      await writeVersion(universe, 'smoke', 'card', '1.0.0', {
        manifest: { dependencies: { '@acme/smoke.hello': '1.0.0' } },
      })
      await editManifest(dir, {
        dependencies: { '@acme/smoke.card': '1.0.0' },
      })
      await expect(plan()).rejects.toThrow(
        'dependency cycle between @acme/smoke.hello@1.0.1, @acme/smoke.card@1.0.1',
      )
    })

    it('leaves a dependent pinned to an older version where it is', async () => {
      const { universe, plan, change } = await shippedHello()
      await writeVersion(universe, 'smoke', 'hello', '0.9.0')
      await writeVersion(universe, 'smoke', 'card', '1.0.0', {
        manifest: { dependencies: { '@acme/smoke.hello': '0.9.0' } },
      })
      await change()
      const { items, stayPut } = await plan()
      expect(items.map((i) => i.label)).toEqual(['@acme/smoke.hello@1.0.1'])
      expect(stayPut).toEqual([
        { label: '@acme/smoke.card@1.0.0', pins: ['@acme/smoke.hello@0.9.0'] },
      ])
    })

    it("moves a changed block's pin onto the version this ship gives what it pins", async () => {
      const s = await setUp()
      const hello = await shipped(s, 'hello', '1.0.0')
      const card = await shipped(s, 'card', '1.0.0', {
        dependencies: { '@acme/smoke.hello': '1.0.0' },
      })
      const workspace = await recordBases(s.workspace, {
        'smoke.hello': '1.0.0',
        'smoke.card': '1.0.0',
      })
      for (const dir of [hello, card]) {
        await writeFile(join(dir, 'src', 'index.ts'), 'export const x = 1\n')
      }
      const { items } = await planShip({
        workspace,
        universe: s.universe,
        envs: s.envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      })
      expect(items.map((i) => [i.label, i.cascade, i.moved])).toEqual([
        ['@acme/smoke.hello@1.0.1', undefined, undefined],
        ['@acme/smoke.card@1.0.1', undefined, ['@acme/smoke.hello@1.0.1']],
      ])
      expect(items[1]!.manifest.dependencies).toEqual({
        '@acme/smoke.hello': '1.0.1',
      })
    })

    it('says whether a workspace copy of a dependent follows it', async () => {
      const s = await setUp()
      const hello = await shipped(s, 'hello', '1.0.0')
      const card = await shipped(s, 'card', '1.0.0', {
        dependencies: { '@acme/smoke.hello': '1.0.0' },
      })
      const workspace = await recordBases(s.workspace, {
        'smoke.hello': '1.0.0',
        'smoke.card': '1.0.0',
      })
      await writeFile(join(hello, 'src', 'index.ts'), 'export const x = 1\n')
      const plan = () =>
        planShip({
          workspace,
          universe: s.universe,
          envs: s.envs,
          exec: realExec,
          registry: fakeRegistry({}),
          bump: 'patch',
          select: [{ type: 'block', library: 'smoke', block: 'hello' }],
        })
      expect((await plan()).items[1]!.cascade).toEqual({ follows: card })
      await writeFile(join(card, 'src', 'index.ts'), 'export const y = 1\n')
      expect((await plan()).items[1]!.cascade).toEqual({ behind: '1.0.0' })
    })

    it('ignores what is not a block file', async () => {
      const { dir, plan } = await shippedHello()
      await writeFile(join(dir, '.DS_Store'), '')
      expect((await plan()).unchanged).toEqual(['smoke.hello'])
    })

    it('fails when the base is missing from the universe', async () => {
      const { universe, workspace, envs, create } = await setUp()
      await create('smoke', 'hello')
      const based = await recordBases(workspace, { 'smoke.hello': '1.0.0' })
      await expect(
        planShip({
          workspace: based,
          universe,
          envs,
          exec: realExec,
          registry: fakeRegistry({}),
          bump: 'patch',
        }),
      ).rejects.toThrow("smoke.hello's base 1.0.0 is not in the universe")
    })
  })

  it('refuses a new block the universe already has', async () => {
    const { universe, workspace, envs, create } = await setUp()
    await create('smoke', 'hello')
    await writeVersion(universe, 'smoke', 'hello', '0.0.1')
    await expect(
      planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      }),
    ).rejects.toThrow(
      'smoke.hello is new in this workspace, but the universe already has it at',
    )
  })

  it('refuses a manifest whose name does not match where it sits', async () => {
    const { universe, workspace, envs, create } = await setUp()
    const { dir } = await create('smoke', 'hello')
    await editManifest(dir, { name: '@acme/smoke.other' })
    await expect(
      planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      }),
    ).rejects.toThrow('"name" must be "@acme/smoke.hello"')
  })

  it('refuses a kind the env does not have', async () => {
    const { universe, workspace, envs, create } = await setUp()
    const { dir } = await create('smoke', 'hello')
    await editManifest(dir, { ashlar: { kind: 'rust' } })
    await expect(
      planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      }),
    ).rejects.toThrow('has no kind "rust"')
  })

  describe('kind rules (open question 13)', () => {
    // testEnv's node kind, offered as three kinds with env-default's rules.
    function rulesEnv(): Env {
      const node = testEnv().kinds.node!
      return {
        id: TEST_ENV_ID,
        kinds: {
          node: { ...node, mayPin: ['node', 'shared'] },
          shared: { ...node, mayPin: ['shared'] },
          'react-client': { ...node, mayPin: ['react-client', 'shared'] },
        },
      }
    }

    async function pinning(
      kind: string,
      dependencies: Record<string, string>,
      field = 'dependencies',
    ) {
      const { universe, workspace, create } = await setUp()
      const envs = [rulesEnv()]
      await writeVersion(universe, 'smoke', 'server', '1.0.0', { kind: 'node' })
      await writeVersion(universe, 'smoke', 'rules', '1.0.0', {
        kind: 'shared',
      })
      const { dir } = await create('smoke', 'board')
      await editManifest(dir, {
        [field]: dependencies,
        ashlar: { kind },
      })
      return {
        universe,
        plan: () =>
          planShip({
            workspace,
            universe,
            envs,
            exec: realExec,
            registry: fakeRegistry({
              '@acme/smoke.server': ['1.0.0'],
              '@acme/smoke.rules': ['1.0.0'],
            }),
            bump: 'patch',
          }),
      }
    }

    it('refuses a pin the kind does not allow, before building', async () => {
      const { plan } = await pinning('react-client', {
        '@acme/smoke.server': '1.0.0',
      })
      await expect(plan()).rejects.toThrow(
        'smoke.board (react-client) pins @acme/smoke.server@1.0.0, a node block. react-client blocks may pin only react-client and shared blocks (@ashlar/env-test@1.0.0). Move what both need into a shared block.',
      )
    })

    it('allows a pin the kind allows, and any devDependency', async () => {
      const allowed = await pinning('react-client', {
        '@acme/smoke.rules': '1.0.0',
      })
      expect((await allowed.plan()).items).toHaveLength(1)
      const dev = await pinning(
        'shared',
        { '@acme/smoke.server': '1.0.0' },
        'devDependencies',
      )
      expect((await dev.plan()).items).toHaveLength(1)
    })

    it('reads the kind of a block in the same ship from the workspace', async () => {
      const { universe, workspace, create } = await setUp()
      const lib = await create('smoke', 'lib')
      await editManifest(lib.dir, { ashlar: { kind: 'node' } })
      const board = await create('smoke', 'board')
      await editManifest(board.dir, {
        dependencies: { '@acme/smoke.lib': '0.0.1' },
        ashlar: { kind: 'shared' },
      })
      await expect(
        planShip({
          workspace,
          universe,
          envs: [rulesEnv()],
          exec: realExec,
          registry: fakeRegistry({}),
          bump: 'patch',
        }),
      ).rejects.toThrow(
        'smoke.board (shared) pins @acme/smoke.lib@0.0.1, a node block.',
      )
    })

    it('never holds a cascaded version to a rule its predecessor broke', async () => {
      const { universe, workspace } = await setUp()
      await writeVersion(universe, 'smoke', 'server', '1.0.0', {
        kind: 'node',
        files: { 'src/index.ts': '// server\n' },
      })
      // Written before the rule existed: a component pinning Node code.
      await writeVersion(universe, 'smoke', 'board', '1.0.0', {
        kind: 'react-client',
        manifest: { dependencies: { '@acme/smoke.server': '1.0.0' } },
      })
      const added = await addBlocks({
        workspace,
        universe,
        ref: { type: 'block', library: 'smoke', block: 'server' },
      })
      await writeFile(
        join(workspace.root, 'blocks', 'smoke', 'server', 'src', 'index.ts'),
        '// changed\n',
      )
      const plan = await planShip({
        workspace: added.workspace,
        universe,
        envs: [rulesEnv()],
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      })
      expect(plan.items.map((i) => i.label)).toEqual([
        '@acme/smoke.server@1.0.1',
        '@acme/smoke.board@1.0.1',
      ])
    })
  })

  describe('pins (spec S7)', () => {
    async function pinning(
      dependencies: Record<string, string>,
      have: Record<string, string[]> = {},
    ) {
      const { universe, workspace, envs, create } = await setUp()
      await writeVersion(universe, 'smoke', 'base', '1.0.0')
      const { dir } = await create('smoke', 'hello')
      await editManifest(dir, { dependencies })
      return planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry(have),
        bump: 'patch',
      })
    }

    it('accepts a pin the universe and the registry both have', async () => {
      const plan = await pinning(
        { '@acme/smoke.base': '1.0.0', 'left-pad': '^1.3.0' },
        { '@acme/smoke.base': ['1.0.0'] },
      )
      expect(plan.items).toHaveLength(1)
    })

    it('refuses a pin the registry does not have yet', async () => {
      await expect(pinning({ '@acme/smoke.base': '1.0.0' })).rejects.toThrow(
        'smoke.hello pins @acme/smoke.base@1.0.0, which http://fake.invalid/ does not have yet. Run `ash publish` first.',
      )
    })

    it('refuses a pin the universe does not have', async () => {
      await expect(
        pinning(
          { '@acme/smoke.base': '2.0.0' },
          { '@acme/smoke.base': ['2.0.0'] },
        ),
      ).rejects.toThrow('which is not in the universe')
    })

    it('accepts a pin on the version a block new in the same ship gets, ordering it first', async () => {
      const { universe, workspace, envs, create } = await setUp()
      const { dir } = await create('smoke', 'app')
      await editManifest(dir, {
        dependencies: { '@acme/smoke.zeta': '0.1.0' },
      })
      await create('smoke', 'zeta')
      const plan = await planShip({
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'minor',
      })
      expect(plan.items.map((i) => i.label)).toEqual([
        '@acme/smoke.zeta@0.1.0',
        '@acme/smoke.app@0.1.0',
      ])
    })

    it('refuses a pin on another version of a block new in the same ship', async () => {
      const { universe, workspace, envs, create } = await setUp()
      await create('smoke', 'hello')
      const { dir } = await create('smoke', 'greet')
      await editManifest(dir, {
        dependencies: { '@acme/smoke.hello': '1.0.0' },
      })
      await expect(
        planShip({
          workspace,
          universe,
          envs,
          exec: realExec,
          registry: fakeRegistry({}),
          bump: 'patch',
        }),
      ).rejects.toThrow(
        'smoke.greet pins @acme/smoke.hello@1.0.0, but smoke.hello is new in this ship and gets 0.0.1. Pin that version.',
      )
    })

    it('refuses blocks in one ship that pin each other', async () => {
      const { universe, workspace, envs, create } = await setUp()
      const a = await create('smoke', 'a')
      const b = await create('smoke', 'b')
      await editManifest(a.dir, { dependencies: { '@acme/smoke.b': '0.0.1' } })
      await editManifest(b.dir, { dependencies: { '@acme/smoke.a': '0.0.1' } })
      await expect(
        planShip({
          workspace,
          universe,
          envs,
          exec: realExec,
          registry: fakeRegistry({}),
          bump: 'patch',
        }),
      ).rejects.toThrow(
        'dependency cycle between @acme/smoke.a@0.0.1, @acme/smoke.b@0.0.1',
      )
    })
  })
})
