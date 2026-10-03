import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Exec, realExec } from '../../exec/index.ts'
import { listBlockFiles } from '../../library/index.ts'
import {
  fakeRegistry,
  makeUniverse,
  TEST_ENV_ID,
  type TestStep,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import {
  addBlocks,
  createBlock,
  initWorkspace,
  loadWorkspace,
} from '../../workspace/index.ts'
import {
  planShip,
  recordShipped,
  type RunShipEvent,
  runShip,
  verifyPlan,
} from '../index.ts'

async function setUp(
  opts: { fail?: (step: TestStep, label: string) => string | undefined } = {},
) {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const { workspace } = await initWorkspace({ dir: await tempDir(), universe })
  const seen: string[] = []
  const envs = [testEnv({ seen, fail: opts.fail })]
  for (const block of ['hello', 'world']) {
    await createBlock({
      workspace,
      universe,
      envs,
      template: 'node',
      library: 'smoke',
      block,
    })
  }
  const plan = () =>
    planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
  return { universe, workspace, envs, seen, plan }
}

const git = async (args: string[], cwd: string) =>
  (await realExec('git', args, { cwd })).stdout

describe('runShip', () => {
  it('verifies every block, then commits them all at once', async () => {
    const { universe, workspace, envs, seen, plan } = await setUp()
    const hello = join(workspace.root, 'blocks', 'smoke', 'hello')
    await writeFile(join(hello, '.npmrc'), 'registry=http://registry.invalid/')
    await mkdir(join(hello, 'node_modules', 'x'), { recursive: true })
    await writeFile(join(hello, 'node_modules', 'x', 'index.js'), '')

    const events: RunShipEvent[] = []
    const planned = await plan()
    const result = await runShip(planned, {
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      onEvent: (e) => events.push(e),
    })

    expect(seen).toEqual([
      'build @acme/smoke.hello@0.0.1',
      'test @acme/smoke.hello@0.0.1',
      'build @acme/smoke.world@0.0.1',
      'test @acme/smoke.world@0.0.1',
    ])
    expect(events.at(-1)).toEqual({ type: 'committed', commit: result.commit })
    expect(await git(['log', '--format=%B', '-1'], universe.root)).toBe(
      'Ship 2 blocks\n\n- @acme/smoke.hello@0.0.1\n- @acme/smoke.world@0.0.1\n\n',
    )
    expect(await git(['status', '--porcelain'], universe.root)).toBe('')

    const version = join(universe.root, 'smoke', 'hello', '0.0.1')
    expect(await listBlockFiles(version)).toEqual([
      'package.json',
      'src/__tests__/index.test.ts',
      'src/index.ts',
    ])
    await expect(access(join(version, '.npmrc'))).rejects.toThrow()
    await expect(access(join(version, 'node_modules'))).rejects.toThrow()
    const shipped = await readFile(join(version, 'package.json'), 'utf8')
    expect(JSON.parse(shipped)).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.1',
      type: 'module',
      ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
    })

    // The workspace waits for the push.
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual({})
    const recorded = await recordShipped(planned, workspace)
    expect(await readFile(join(hello, 'package.json'), 'utf8')).toBe(shipped)
    expect(recorded.config.bases).toEqual({
      'smoke.hello': '0.0.1',
      'smoke.world': '0.0.1',
    })
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual(
      recorded.config.bases,
    )
  })

  it('has nothing left to ship afterwards', async () => {
    const { universe, workspace, envs } = await setUp()
    const first = await planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    await runShip(first, {
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      onEvent: () => {},
    })
    const after = await recordShipped(first, workspace)
    const again = await planShip({
      workspace: after,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    expect(again.items).toEqual([])
    expect(again.unchanged).toEqual(['smoke.hello', 'smoke.world'])
  })

  it('writes nothing when a test fails', async () => {
    const { universe, workspace, envs, plan } = await setUp({
      fail: (step, label) =>
        step === 'test' && label.includes('world')
          ? '1 test failed'
          : undefined,
    })
    const head = await git(['rev-parse', 'HEAD'], universe.root)
    await expect(
      runShip(await plan(), {
        workspace,
        universe,
        envs,
        exec: realExec,
        registry: fakeRegistry({}),
        onEvent: () => {},
      }),
    ).rejects.toThrow('@acme/smoke.world@0.0.1: test failed: 1 test failed')
    await expect(
      access(join(universe.root, 'smoke', 'hello')),
    ).rejects.toThrow()
    expect(await git(['rev-parse', 'HEAD'], universe.root)).toBe(head)
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual({})
    const manifest = JSON.parse(
      await readFile(
        join(workspace.root, 'blocks', 'smoke', 'hello', 'package.json'),
        'utf8',
      ),
    )
    expect(manifest.version).toBe('0.0.0')
  })

  it('leaves nothing behind, in the index either, when the commit fails', async () => {
    const { universe, workspace, envs, plan } = await setUp()
    const failingCommit: Exec = async (command, args, opts) =>
      args.includes('commit')
        ? { code: 1, stdout: '', stderr: 'Author identity unknown' }
        : realExec(command, args, opts)
    await expect(
      runShip(await plan(), {
        workspace,
        universe,
        envs,
        exec: failingCommit,
        registry: fakeRegistry({}),
        onEvent: () => {},
      }),
    ).rejects.toThrow('Author identity unknown')
    await expect(
      access(join(universe.root, 'smoke', 'hello')),
    ).rejects.toThrow()
    expect(await git(['status', '--porcelain'], universe.root)).toBe('')
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual({})
  })

  describe('a changed block', () => {
    // Ships hello and world as 0.0.1, then changes hello.
    async function changed(
      opts: Parameters<typeof setUp>[0] & { exec?: Exec } = {},
    ) {
      const s = await setUp(opts)
      const first = await s.plan()
      await runShip(first, {
        ...s,
        exec: realExec,
        registry: fakeRegistry({}),
        onEvent: () => {},
      })
      const workspace = await recordShipped(first, s.workspace)
      const hello = join(workspace.root, 'blocks', 'smoke', 'hello')
      await writeFile(join(hello, 'src', 'index.ts'), 'export const v = 2\n')
      const plan = await planShip({
        workspace,
        universe: s.universe,
        envs: s.envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
      })
      const ship = () =>
        runShip(plan, {
          workspace,
          universe: s.universe,
          envs: s.envs,
          exec: opts.exec ?? realExec,
          registry: fakeRegistry({}),
          onEvent: () => {},
        })
      return { ...s, workspace, plan, ship }
    }

    it('commits only its new version, leaving the older one as it was', async () => {
      const { universe, plan, ship } = await changed()
      expect(plan.items.map((i) => i.label)).toEqual([
        '@acme/smoke.hello@0.0.2',
      ])
      await ship()
      expect(
        await git(
          ['show', '--name-only', '--format=%s', 'HEAD'],
          universe.root,
        ),
      ).toBe(
        'Ship @acme/smoke.hello@0.0.2\n\nsmoke/hello/0.0.2/package.json\nsmoke/hello/0.0.2/src/__tests__/index.test.ts\nsmoke/hello/0.0.2/src/index.ts\n',
      )
      expect(
        await readFile(
          join(universe.root, 'smoke', 'hello', '0.0.2', 'src', 'index.ts'),
          'utf8',
        ),
      ).toBe('export const v = 2\n')
      expect(await git(['status', '--porcelain'], universe.root)).toBe('')
    })

    it('keeps the older version when a test fails', async () => {
      const { universe, ship } = await changed({
        fail: (step, label) =>
          step === 'test' && label.endsWith('0.0.2') ? '1 failed' : undefined,
      })
      await expect(ship()).rejects.toThrow('test failed: 1 failed')
      expect(
        await listBlockFiles(join(universe.root, 'smoke', 'hello')),
      ).toEqual([
        '0.0.1/package.json',
        '0.0.1/src/__tests__/index.test.ts',
        '0.0.1/src/index.ts',
      ])
    })

    it('keeps the older version when the commit fails', async () => {
      const failingCommit: Exec = async (command, args, opts) =>
        args.includes('commit') && args.some((a) => a.includes('0.0.2'))
          ? { code: 1, stdout: '', stderr: 'Author identity unknown' }
          : realExec(command, args, opts)
      const { universe, ship } = await changed({ exec: failingCommit })
      await expect(ship()).rejects.toThrow('Author identity unknown')
      expect(
        await listBlockFiles(join(universe.root, 'smoke', 'hello')),
      ).toEqual([
        '0.0.1/package.json',
        '0.0.1/src/__tests__/index.test.ts',
        '0.0.1/src/index.ts',
      ])
      expect(await git(['status', '--porcelain'], universe.root)).toBe('')
    })
  })

  describe('a change merged onto a newer version', () => {
    const lines = (...l: string[]) => `${l.join('\n')}\n`
    // Ships hello as 0.0.1, puts a 0.0.2 that changed its last line in the
    // universe, and changes its first line in the workspace.
    async function merged(opts: Parameters<typeof setUp>[0] = {}) {
      const s = await setUp(opts)
      const hello = join(s.workspace.root, 'blocks', 'smoke', 'hello')
      const index = join(hello, 'src', 'index.ts')
      await writeFile(index, lines('a', 'b', 'c', 'd', 'e'))
      const first = await s.plan()
      await runShip(first, {
        ...s,
        exec: realExec,
        registry: fakeRegistry({}),
        onEvent: () => {},
      })
      const workspace = await recordShipped(first, s.workspace)
      await writeVersion(s.universe, 'smoke', 'hello', '0.0.2', {
        files: {
          'src/index.ts': lines('a', 'b', 'c', 'd', 'E'),
          'src/__tests__/index.test.ts': '// tests @acme/smoke.hello\n',
        },
      })
      await writeFile(index, lines('A', 'b', 'c', 'd', 'e'))
      const plan = await planShip({
        workspace,
        universe: s.universe,
        envs: s.envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
        select: [{ type: 'block', library: 'smoke', block: 'hello' }],
      })
      const ship = () =>
        runShip(plan, {
          workspace,
          universe: s.universe,
          envs: s.envs,
          exec: realExec,
          registry: fakeRegistry({}),
          onEvent: () => {},
        })
      return { ...s, workspace, hello, index, plan, ship }
    }

    it('commits the merge, and the workspace gets it once recorded', async () => {
      const { universe, workspace, hello, index, plan, ship } = await merged()
      expect(plan.items.map((i) => i.label)).toEqual([
        '@acme/smoke.hello@0.0.3',
      ])
      await ship()
      const committed = join(universe.root, 'smoke', 'hello', '0.0.3')
      expect(await readFile(join(committed, 'src', 'index.ts'), 'utf8')).toBe(
        lines('A', 'b', 'c', 'd', 'E'),
      )
      // Untouched until the push.
      expect(await readFile(index, 'utf8')).toBe(lines('A', 'b', 'c', 'd', 'e'))
      const recorded = await recordShipped(plan, workspace)
      expect(recorded.config.bases['smoke.hello']).toBe('0.0.3')
      expect(await listBlockFiles(hello)).toEqual(
        await listBlockFiles(committed),
      )
      expect(await readFile(index, 'utf8')).toBe(lines('A', 'b', 'c', 'd', 'E'))
      expect(await readFile(join(hello, 'package.json'), 'utf8')).toBe(
        await readFile(join(committed, 'package.json'), 'utf8'),
      )
    })

    it('says how to get at a merge that fails its tests', async () => {
      const { universe, index, ship } = await merged({
        fail: (step, label) =>
          step === 'test' && label.endsWith('0.0.3') ? '1 failed' : undefined,
      })
      await expect(ship()).rejects.toThrow(
        'That is your change to smoke.hello merged onto 0.0.2. Run `ash update smoke.hello` to bring the merge into your workspace, fix it there, then ship.',
      )
      await expect(
        access(join(universe.root, 'smoke', 'hello', '0.0.3')),
      ).rejects.toThrow()
      expect(await readFile(index, 'utf8')).toBe(lines('A', 'b', 'c', 'd', 'e'))
    })
  })

  it('verifies a block pinned by another in the ship first, and packs it for that one', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['smoke'],
    })
    const { workspace } = await initWorkspace({
      dir: await tempDir(),
      universe,
    })
    const seen: string[] = []
    const envs = [testEnv({ seen })]
    const create = (block: string) =>
      createBlock({
        workspace,
        universe,
        envs,
        template: 'node',
        library: 'smoke',
        block,
      })
    const app = await create('app')
    await create('zeta')
    const file = join(app.dir, 'package.json')
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(
      file,
      JSON.stringify({
        ...manifest,
        dependencies: { '@acme/smoke.zeta': '0.0.1' },
      }),
    )
    const events: RunShipEvent[] = []
    const plan = await planShip({
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    await runShip(plan, {
      workspace,
      universe,
      envs,
      exec: realExec,
      registry: fakeRegistry({}),
      onEvent: (e) => events.push(e),
    })
    expect(seen).toEqual([
      'build @acme/smoke.zeta@0.0.1',
      'test @acme/smoke.zeta@0.0.1',
      'build @acme/smoke.app@0.0.1',
      'test @acme/smoke.app@0.0.1',
    ])
    expect(
      events
        .filter((e) => e.type === 'task-start')
        .map((e) => `${e.task} ${e.block}`),
    ).toContain('pack @acme/smoke.zeta@0.0.1')
    expect(
      events.some(
        (e) =>
          e.type === 'task-start' &&
          e.task === 'pack' &&
          e.block.includes('app'),
      ),
    ).toBe(false)
  })

  describe('the cascade', () => {
    // Ships hello and world as 0.0.1; the universe also has card@1.0.0
    // pinning hello and page@1.0.0 pinning card. The workspace adds card,
    // unchanged, and changes hello.
    async function cascading(opts: Parameters<typeof setUp>[0] = {}) {
      const s = await setUp(opts)
      const first = await s.plan()
      await runShip(first, {
        ...s,
        exec: realExec,
        registry: fakeRegistry({}),
        onEvent: () => {},
      })
      let workspace = await recordShipped(first, s.workspace)
      await writeVersion(s.universe, 'smoke', 'card', '1.0.0', {
        manifest: { dependencies: { '@acme/smoke.hello': '0.0.1' } },
        files: { 'src/index.ts': '// card\n' },
      })
      await writeVersion(s.universe, 'smoke', 'page', '1.0.0', {
        manifest: { dependencies: { '@acme/smoke.card': '1.0.0' } },
        files: { 'src/index.ts': '// page\n' },
      })
      ;({ workspace } = await addBlocks({
        workspace,
        universe: s.universe,
        ref: { type: 'block', library: 'smoke', block: 'card' },
      }))
      const hello = join(workspace.root, 'blocks', 'smoke', 'hello')
      await writeFile(join(hello, 'src', 'index.ts'), 'export const v = 2\n')
      const plan = await planShip({
        workspace,
        universe: s.universe,
        envs: s.envs,
        exec: realExec,
        registry: fakeRegistry({}),
        bump: 'patch',
        select: [{ type: 'block', library: 'smoke', block: 'hello' }],
      })
      const ship = () =>
        runShip(plan, {
          workspace,
          universe: s.universe,
          envs: s.envs,
          exec: realExec,
          registry: fakeRegistry({}),
          onEvent: () => {},
        })
      return { ...s, workspace, plan, ship }
    }

    it('commits a change and new versions of its dependents at once', async () => {
      const { universe, workspace, plan, ship, seen } = await cascading()
      expect(plan.items.map((i) => i.label)).toEqual([
        '@acme/smoke.hello@0.0.2',
        '@acme/smoke.card@1.0.1',
        '@acme/smoke.page@1.0.1',
      ])
      seen.length = 0
      await ship()
      expect(seen).toEqual([
        'build @acme/smoke.hello@0.0.2',
        'test @acme/smoke.hello@0.0.2',
        'build @acme/smoke.card@1.0.1',
        'test @acme/smoke.card@1.0.1',
        'build @acme/smoke.page@1.0.1',
        'test @acme/smoke.page@1.0.1',
      ])
      expect(
        await git(
          ['show', '--name-only', '--format=%B', 'HEAD'],
          universe.root,
        ),
      ).toBe(
        [
          'Ship @acme/smoke.hello@0.0.2 and 2 dependents',
          '',
          'New versions of the blocks that depend on it:',
          '- @acme/smoke.card@1.0.1',
          '- @acme/smoke.page@1.0.1',
          '',
          '',
          'smoke/card/1.0.1/package.json',
          'smoke/card/1.0.1/src/index.ts',
          'smoke/hello/0.0.2/package.json',
          'smoke/hello/0.0.2/src/__tests__/index.test.ts',
          'smoke/hello/0.0.2/src/index.ts',
          'smoke/page/1.0.1/package.json',
          'smoke/page/1.0.1/src/index.ts',
          '',
        ].join('\n'),
      )
      const manifest = (path: string) =>
        readFile(join(universe.root, 'smoke', path, 'package.json'), 'utf8')
      expect(JSON.parse(await manifest('page/1.0.1'))).toEqual({
        name: '@acme/smoke.page',
        version: '1.0.1',
        dependencies: { '@acme/smoke.card': '1.0.1' },
        ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
      })
      expect(JSON.parse(await manifest('card/1.0.0')).dependencies).toEqual({
        '@acme/smoke.hello': '0.0.1',
      })

      // The workspace's card was the version it replaced, unchanged, so it
      // follows; page is not in the workspace.
      const recorded = await recordShipped(plan, workspace)
      expect(recorded.config.bases).toEqual({
        'smoke.card': '1.0.1',
        'smoke.hello': '0.0.2',
        'smoke.world': '0.0.1',
      })
      expect(
        await readFile(
          join(workspace.root, 'blocks', 'smoke', 'card', 'package.json'),
          'utf8',
        ),
      ).toBe(await manifest('card/1.0.1'))
      expect(JSON.parse(await manifest('card/1.0.0')).version).toBe('1.0.0')
    })

    it('writes nothing in any library when a dependent fails its tests', async () => {
      const { universe, ship } = await cascading({
        fail: (step, label) =>
          step === 'test' && label === '@acme/smoke.page@1.0.1'
            ? '1 failed'
            : undefined,
      })
      const head = await git(['rev-parse', 'HEAD'], universe.root)
      await expect(ship()).rejects.toThrow(
        '@acme/smoke.page@1.0.1: test failed: 1 failed',
      )
      expect(await git(['rev-parse', 'HEAD'], universe.root)).toBe(head)
      for (const dir of ['hello/0.0.2', 'card/1.0.1', 'page/1.0.1']) {
        await expect(
          access(join(universe.root, 'smoke', dir)),
        ).rejects.toThrow()
      }
    })
  })

  describe('verifyPlan', () => {
    it('builds only, when asked, and hands the snapshots on', async () => {
      const { universe, envs, seen, plan } = await setUp()
      const snapshots = await verifyPlan(
        await plan(),
        {
          universe,
          envs,
          exec: realExec,
          registry: fakeRegistry({}),
          steps: 'build',
          onEvent: () => {},
        },
        async (staging) => listBlockFiles(join(staging, 'smoke.hello')),
      )
      expect(seen).toEqual([
        'build @acme/smoke.hello@0.0.1',
        'build @acme/smoke.world@0.0.1',
      ])
      expect(snapshots).toEqual([
        'package.json',
        'src/__tests__/index.test.ts',
        'src/index.ts',
      ])
    })

    it('removes the snapshots when what follows fails', async () => {
      const { universe, envs, plan } = await setUp()
      let staging = ''
      await expect(
        verifyPlan(
          await plan(),
          {
            universe,
            envs,
            exec: realExec,
            registry: fakeRegistry({}),
            steps: 'test',
            onEvent: () => {},
          },
          async (dir) => {
            staging = dir
            throw new Error('commit failed')
          },
        ),
      ).rejects.toThrow('commit failed')
      await expect(access(staging)).rejects.toThrow()
    })
  })
})
