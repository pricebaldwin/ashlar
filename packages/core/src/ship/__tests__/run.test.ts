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
} from '../../testing.ts'
import {
  createBlock,
  initWorkspace,
  loadWorkspace,
} from '../../workspace/index.ts'
import { planShip, type RunShipEvent, runShip } from '../index.ts'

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
      registry: fakeRegistry({}),
      bump: 'patch',
    })
  return { universe, workspace, envs, seen, plan }
}

const git = async (args: string[], cwd: string) =>
  (await realExec('git', args, { cwd })).stdout

describe('runShip', () => {
  it('verifies every block, then commits them all at once and records bases', async () => {
    const { universe, workspace, envs, seen, plan } = await setUp()
    const hello = join(workspace.root, 'blocks', 'smoke', 'hello')
    await writeFile(join(hello, '.npmrc'), 'registry=http://registry.invalid/')
    await mkdir(join(hello, 'node_modules', 'x'), { recursive: true })
    await writeFile(join(hello, 'node_modules', 'x', 'index.js'), '')

    const events: RunShipEvent[] = []
    const result = await runShip(await plan(), {
      workspace,
      universe,
      envs,
      exec: realExec,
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
      ashlar: { kind: 'node', builtWith: TEST_ENV_ID },
    })
    expect(await readFile(join(hello, 'package.json'), 'utf8')).toBe(shipped)

    expect(result.workspace.config.bases).toEqual({
      'smoke.hello': '0.0.1',
      'smoke.world': '0.0.1',
    })
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual(
      result.workspace.config.bases,
    )
  })

  it('has nothing left to ship afterwards', async () => {
    const { universe, workspace, envs } = await setUp()
    const first = await planShip({
      workspace,
      universe,
      envs,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
    const { workspace: after } = await runShip(first, {
      workspace,
      universe,
      envs,
      exec: realExec,
      onEvent: () => {},
    })
    const again = await planShip({
      workspace: after,
      universe,
      envs,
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
        onEvent: () => {},
      }),
    ).rejects.toThrow('Author identity unknown')
    await expect(
      access(join(universe.root, 'smoke', 'hello')),
    ).rejects.toThrow()
    expect(await git(['status', '--porcelain'], universe.root)).toBe('')
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual({})
  })
})
