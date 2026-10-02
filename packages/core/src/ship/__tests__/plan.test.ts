import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../env/index.ts'
import { type BlockRef, parseBlockRef } from '../../identity/index.ts'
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
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    expect(plan.items[0]!.manifest).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.1',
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
    async function shipped() {
      const s = await setUp()
      const { dir } = await s.create('smoke', 'hello')
      await copyBlockFiles(
        dir,
        join(s.universe.root, 'smoke', 'hello', '0.0.1'),
      )
      const workspace: Workspace = await recordBases(s.workspace, {
        'smoke.hello': '0.0.1',
      })
      const plan = () =>
        planShip({
          workspace,
          universe: s.universe,
          envs: s.envs,
          registry: fakeRegistry({}),
          bump: 'patch',
        })
      return { ...s, dir, plan }
    }

    it('skips a block that matches its base', async () => {
      const { plan } = await shipped()
      expect(await plan()).toMatchObject({
        items: [],
        unchanged: ['smoke.hello'],
      })
    })

    it('stops the whole ship when a block changed since its base', async () => {
      const { dir, plan } = await shipped()
      await writeFile(
        join(dir, 'src', 'index.ts'),
        'export const changed = 1\n',
      )
      await expect(plan()).rejects.toThrow(
        'smoke.hello changed since its base 0.0.1. Shipping a change to an existing block is not implemented yet.',
      )
    })

    it('ignores what is not a block file', async () => {
      const { dir, plan } = await shipped()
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
        registry: fakeRegistry({}),
        bump: 'patch',
      }),
    ).rejects.toThrow(
      'smoke.hello is new in this workspace, but the universe already has it',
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
        registry: fakeRegistry({}),
        bump: 'patch',
      }),
    ).rejects.toThrow('has no kind "rust"')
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

    it('refuses a pin on a block new in the same ship', async () => {
      const { universe, workspace, envs, create } = await setUp()
      await create('smoke', 'hello')
      const { dir } = await create('smoke', 'greet')
      await editManifest(dir, {
        dependencies: { '@acme/smoke.hello': '0.0.1' },
      })
      await expect(
        planShip({
          workspace,
          universe,
          envs,
          registry: fakeRegistry({}),
          bump: 'patch',
        }),
      ).rejects.toThrow(
        'smoke.greet pins @acme/smoke.hello, which is new in this ship. Ship smoke.hello first',
      )
    })
  })
})
