import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Exec, realExec, updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir, testEnv } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

// npm view answers for left-pad, at an old version; pnpm only makes the
// node_modules it would; git runs for real.
const exec: Exec = async (command, args, opts) => {
  if (command === 'npm' && args[0] === 'view') {
    return {
      code: 0,
      stdout: JSON.stringify({
        versions: ['1.3.0'],
        time: { '1.3.0': '2018-04-09T00:00:00.000Z' },
      }),
      stderr: '',
    }
  }
  if (command === 'pnpm') {
    await mkdir(join(opts.cwd, 'node_modules'), { recursive: true })
    for (const entry of await readdir(join(opts.cwd, 'packages'))) {
      await mkdir(join(opts.cwd, 'packages', entry, 'node_modules'), {
        recursive: true,
      })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return realExec(command, args, opts)
}

async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const ash = (...argv: string[]) =>
    runAsh(argv, { cwd, configDir, envs: [testEnv()], exec })
  await ash('init')
  await ash('create', 'node', 'smoke.hello')
  return { cwd, ash }
}

describe('ash install', () => {
  it('adds a dependency to a block and installs it in the harness', async () => {
    const { cwd, ash } = await setUp()
    const result = await ash('install', 'left-pad', 'smoke.hello')
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(
      "Added left-pad ^1.3.0 to smoke.hello's dependencies\nInstalled it in the workspace harness.\n",
    )
    const manifest = JSON.parse(
      await readFile(
        join(cwd, 'blocks', 'smoke', 'hello', 'package.json'),
        'utf8',
      ),
    )
    expect(manifest.dependencies).toEqual({ 'left-pad': '^1.3.0' })
    const dev = JSON.parse(
      await readFile(
        join(
          cwd,
          '.ashlar',
          'harness',
          'packages',
          'smoke.hello',
          'package.json',
        ),
        'utf8',
      ),
    )
    expect(dev.dependencies).toEqual({ 'left-pad': '^1.3.0' })
  })

  it("takes .block for a block of the workspace's default library, on both sides", async () => {
    const { cwd, ash } = await setUp()
    await ash('init', '--library', 'smoke')
    await ash('create', 'node', '.rules')
    const result = await ash('install', '.rules', '.hello')
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain(
      "Added @acme/smoke.rules 0.0.1 to smoke.hello's dependencies",
    )
    const manifest = JSON.parse(
      await readFile(
        join(cwd, 'blocks', 'smoke', 'hello', 'package.json'),
        'utf8',
      ),
    )
    expect(manifest.dependencies).toEqual({ '@acme/smoke.rules': '0.0.1' })
  })

  it('says when it links a block into the app, and that its install is next', async () => {
    const { cwd, ash } = await setUp()
    await writeFile(join(cwd, 'package.json'), '{"name":"game"}\n')
    const result = await ash('install', 'left-pad', 'smoke.hello')
    expect(result.stdout).toBe(
      [
        "Added left-pad ^1.3.0 to smoke.hello's dependencies",
        'Installed it in the workspace harness.',
        'Linked @acme/smoke.hello into package.json',
        'Next: pnpm install, so the app sees the change',
        '',
      ].join('\n'),
    )
  })

  it.each([
    [['left-pad', 'smoke'], '"smoke" is a library'],
    [['left-pad', 'smoke.hello@1.0.0'], 'so leave off @1.0.0'],
    [['left-pad', 'smoke.nope'], 'smoke.nope is not in this workspace'],
  ])('refuses %j', async (argv, why) => {
    const { ash } = await setUp()
    const result = await ash('install', ...argv)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
  })
})
