import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commitPaths, realExec, updateUserConfig } from '@ashlar/core'
import {
  addRemote,
  cloneRemote,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '@ashlar/core/testing'
import { ENV_DEFAULT_ID } from '@ashlar/env-default'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

const lines = (...l: string[]) => `${l.join('\n')}\n`
const git = async (args: string[], cwd: string) =>
  (await realExec('git', args, { cwd })).stdout.trim()

// smoke.hello 1.0.0 in the universe and added to a workspace, and
// smoke.card 1.0.0 pinning it.
async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  await writeVersion(universe, 'smoke', 'hello', '1.0.0', {
    files: { 'src/index.ts': lines('// hello', 'a', 'b', 'c', 'end') },
  })
  await writeVersion(universe, 'smoke', 'card', '1.0.0', {
    manifest: { dependencies: { '@acme/smoke.hello': '1.0.0' } },
    files: { 'src/index.ts': '// card\n' },
  })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const opts = { cwd, configDir, envs: [testEnv()] }
  const ash = (...argv: string[]) => runAsh(argv, opts)
  expect((await ash('init')).exitCode).toBe(0)
  expect((await ash('add', 'smoke.hello')).exitCode).toBe(0)
  const block = join(cwd, 'blocks', 'smoke', 'hello')
  const index = join(block, 'src', 'index.ts')
  // Everything a test or build must leave as it was.
  const snapshot = async () => ({
    head: await git(['rev-parse', 'HEAD'], universe.root),
    status: await git(['status', '--porcelain'], universe.root),
    workspace: await readFile(join(cwd, '.ashlar', 'workspace.json'), 'utf8'),
    manifest: await readFile(join(block, 'package.json'), 'utf8'),
    index: await readFile(index, 'utf8'),
  })
  return { universe, opts, ash, index, snapshot }
}

describe('ash test --isolated', () => {
  it('builds and tests what ship would make, dependents included, and writes nothing', async () => {
    const { ash, index, snapshot } = await setUp()
    await writeFile(index, lines('// HELLO', 'a', 'b', 'c', 'end'))
    const before = await snapshot()
    const result = await ash('test', '--isolated')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        `Verifying @acme/smoke.hello@1.0.1 (node, ${TEST_ENV_ID}), changed from 1.0.0`,
        '  build',
        '  test',
        '  pack',
        '    packed for the blocks that pin it',
        `Verifying @acme/smoke.card@1.0.1 (node, ${TEST_ENV_ID}), a dependent, from 1.0.0, now pinning @acme/smoke.hello@1.0.1`,
        '  build',
        '  test',
        'Built and tested @acme/smoke.hello@1.0.1, @acme/smoke.card@1.0.1 in isolation, as they would ship. Nothing was committed or published.',
        'That is against your local universe: ash ship pulls first, so it may merge further.',
        '',
      ].join('\n'),
    )
    expect(await snapshot()).toEqual(before)
  })

  it('fails on a conflicting merge without writing markers', async () => {
    const { universe, ash, index, snapshot } = await setUp()
    await writeVersion(universe, 'smoke', 'hello', '1.0.1', {
      files: { 'src/index.ts': lines('// hello', 'a', 'b', 'c', 'END') },
    })
    await writeFile(index, lines('// hello', 'a', 'b', 'c', 'End'))
    const before = await snapshot()
    const result = await ash('test', '--isolated', 'smoke.hello')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'Not verified: merging your changes onto the newest versions conflicts, for smoke.hello onto 1.0.1 (src/index.ts). Run `ash update smoke.hello` to bring the merges into your workspace and resolve them.',
    )
    expect(await snapshot()).toEqual(before)
  })

  it('reads the local universe without pulling from its upstream', async () => {
    const { universe, ash, index } = await setUp()
    const clone = await cloneRemote(await addRemote(universe))
    await writeFile(join(clone, 'theirs.md'), '')
    await commitPaths(realExec, clone, 'Theirs', ['theirs.md'])
    await git(['push', '--quiet'], clone)
    const head = await git(['rev-parse', 'HEAD'], universe.root)
    await writeFile(index, lines('// HELLO', 'a', 'b', 'c', 'end'))
    expect((await ash('test', '--isolated')).exitCode).toBe(0)
    expect(await git(['rev-parse', 'HEAD'], universe.root)).toBe(head)
  })

  it('says when there is nothing to test', async () => {
    const { ash } = await setUp()
    expect((await ash('test', '--isolated')).stdout).toBe(
      'Nothing to test: every block matches its base.\n',
    )
  })

  it('refuses a version', async () => {
    const { ash } = await setUp()
    const result = await ash('test', '--isolated', 'smoke.hello@1.0.0')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      '"smoke.hello@1.0.0": test checks the versions ship would make, so leave off @1.0.0',
    )
  })
})

describe('ash build --isolated', () => {
  it('builds what ship would make without testing it', async () => {
    const { ash, index, snapshot } = await setUp()
    await writeFile(index, lines('// HELLO', 'a', 'b', 'c', 'end'))
    const before = await snapshot()
    const result = await ash('build', '--isolated', 'smoke.hello')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('  test\n')
    expect(result.stdout).toContain(
      'Built @acme/smoke.hello@1.0.1, @acme/smoke.card@1.0.1 in isolation, as they would ship.',
    )
    expect(await snapshot()).toEqual(before)
  })
})

describe('ash test, in place', () => {
  it('tests each block in the workspace harness', async () => {
    const { ash } = await setUp()
    const result = await ash('test')
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(
      [
        'Installed the workspace harness in .ashlar/harness/',
        'Commit .ashlar/harness/pnpm-lock.yaml with your blocks, so CI installs the same versions',
        `Testing @acme/smoke.hello (node, ${TEST_ENV_ID})`,
        '  test',
        'Tested 1 block in place. ash test --isolated tests what ship would make.',
        '',
      ].join('\n'),
    )
    // The harness is up to date now, so it isn't installed again.
    expect((await ash('build')).stdout).toBe(
      [
        `Checking @acme/smoke.hello (node, ${TEST_ENV_ID})`,
        '  build',
        'Type-checked 1 block in place. ash build --isolated builds what ship would make.',
        '',
      ].join('\n'),
    )
  }, 120_000)

  it('fails naming each block that failed', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['test'], {
      ...opts,
      envs: [
        testEnv({
          fail: (step) => (step === 'test' ? '2 tests failed' : undefined),
        }),
      ],
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      '1 of 1 block failed:\n- @acme/smoke.hello@1.0.0: test failed: 2 tests failed',
    )
  }, 120_000)
})

// The real tools: env-default's toolchain, installed by pnpm in the harness.
describe('ash test and build in place, with the default env', () => {
  it('passes a new block and fails what ship would refuse', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      env: ENV_DEFAULT_ID,
      libraries: ['game'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const cwd = await tempDir()
    const ash = (...argv: string[]) => runAsh(argv, { cwd, configDir })
    await ash('init')
    await ash('create', 'shared', 'game.rules')
    const passed = await ash('test')
    expect(passed.stderr).toBe('')
    expect(passed.stdout).toContain('Tested 1 block in place.')

    const index = join(cwd, 'blocks', 'game', 'rules', 'src', 'index.ts')
    await writeFile(index, `${await readFile(index, 'utf8')}console.log(1)\n`)
    const failed = await ash('build')
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain("error TS2584: Cannot find name 'console'")
  }, 300_000)
})
