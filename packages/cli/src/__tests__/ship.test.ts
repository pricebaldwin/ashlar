import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  commitPaths,
  type Exec,
  realExec,
  UNIVERSE_FILE,
  updateUserConfig,
} from '@ashlar/core'
import {
  addRemote,
  cloneRemote,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
} from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

// git runs for real; npm is scripted as a registry that starts empty.
function scriptedNpm(opts: { publishFails?: boolean } = {}) {
  const have: Record<string, string[]> = {}
  const published: string[] = []
  const exec: Exec = async (command, args, o) => {
    if (command !== 'npm') return realExec(command, args, o)
    if (args[0] === 'view') {
      const versions = have[args[1]!]
      return versions
        ? { code: 0, stdout: JSON.stringify({ versions }), stderr: '' }
        : { code: 1, stdout: '', stderr: 'npm error code E404' }
    }
    if (args[0] === 'publish') {
      if (opts.publishFails) {
        return { code: 1, stdout: '', stderr: 'npm error code E401' }
      }
      const m = JSON.parse(await readFile(join(o.cwd, 'package.json'), 'utf8'))
      published.push(`${m.name}@${m.version}`)
      have[m.name] = [...(have[m.name] ?? []), m.version]
      return { code: 0, stdout: '', stderr: '' }
    }
    throw new Error(`unexpected npm ${args.join(' ')}`)
  }
  return { exec, published }
}

async function setUp(npm = scriptedNpm()) {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const opts = {
    cwd: await tempDir(),
    configDir,
    envs: [testEnv()],
    exec: npm.exec,
  }
  expect((await runAsh(['init'], opts)).exitCode).toBe(0)
  const ash = (...argv: string[]) => runAsh(argv, opts)
  return { universe, opts, ash, published: npm.published }
}

const git = async (args: string[], cwd: string) =>
  (await realExec('git', args, { cwd })).stdout.trim()

describe('ash ship', () => {
  it('verifies, commits, and publishes a new block', async () => {
    const { universe, ash, published } = await setUp()
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const sha = (await git(['rev-parse', 'HEAD'], universe.root)).slice(0, 7)
    expect(result.stdout).toBe(
      [
        `Verifying @acme/smoke.hello@0.0.1 (node, ${TEST_ENV_ID})`,
        '  build',
        '  test',
        `Shipped @acme/smoke.hello@0.0.1 as ${sha}`,
        'Publishing 1 version to http://registry.invalid/:',
        `@acme/smoke.hello@0.0.1 (node, ${TEST_ENV_ID})`,
        '  build',
        '  push',
        '    published to http://registry.invalid/ as latest',
        'Published 1 version.',
        '',
      ].join('\n'),
    )
    expect(published).toEqual(['@acme/smoke.hello@0.0.1'])
  })

  it('has nothing to ship once every block matches its base', async () => {
    const { ash } = await setUp()
    expect((await ash('ship')).stdout).toBe(
      'Nothing to ship: this workspace has no blocks yet. Start one with `ash create`.\n',
    )
    await ash('create', 'node', 'smoke.hello')
    await ash('ship', '--minor')
    const again = await ash('ship')
    expect(again.exitCode).toBe(0)
    expect(again.stdout).toBe(
      'Nothing to ship: every block matches its base.\n',
    )
  })

  it('ships only what is named, at the chosen bump', async () => {
    const { universe, ash } = await setUp()
    await ash('create', 'node', 'smoke.hello')
    await ash('create', 'node', 'smoke.world')
    const result = await ash('ship', 'smoke.world', '--major')
    expect(result.exitCode).toBe(0)
    expect(await git(['ls-files', 'smoke'], universe.root)).toBe(
      'smoke/ashlar.library.json\nsmoke/world/1.0.0/package.json\nsmoke/world/1.0.0/src/__tests__/index.test.ts\nsmoke/world/1.0.0/src/index.ts',
    )
  })

  it('leaves publishing to the user in manual mode', async () => {
    const { universe, ash, published } = await setUp()
    const file = join(universe.root, UNIVERSE_FILE)
    const config = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...config, publish: 'manual' }))
    await commitPaths(realExec, universe.root, 'Manual', [UNIVERSE_FILE])
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      'Publish mode is manual: run `ash publish` when ready.',
    )
    expect(published).toEqual([])
  })

  it('pushes to the upstream before publishing', async () => {
    const { universe, ash } = await setUp()
    const remote = await addRemote(universe)
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(0)
    const lines = result.stdout.split('\n')
    expect(lines.indexOf('Pushed to origin/main')).toBeLessThan(
      lines.indexOf('Publishing 1 version to http://registry.invalid/:'),
    )
    expect(await git(['log', '--format=%s', '-1', 'main'], remote)).toBe(
      'Ship @acme/smoke.hello@0.0.1',
    )
  })

  it('stops before publishing when the push fails', async () => {
    const npm = scriptedNpm()
    const exec: Exec = async (command, args, o) =>
      command === 'git' &&
      args[0] === 'push' &&
      !args.includes('--set-upstream')
        ? {
            code: 1,
            stdout: '',
            stderr: ' ! [rejected]        HEAD -> main (fetch first)',
          }
        : npm.exec(command, args, o)
    const { universe, ash, published } = await setUp({ ...npm, exec })
    await addRemote(universe)
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('shipped as commit')
    expect(result.stderr).toContain('the push to origin/main failed')
    expect(result.stderr).toContain('[rejected]')
    expect(result.stderr).toContain('Nothing was published.')
    expect(published).toEqual([])
  })

  it('refuses when the universe has diverged from its upstream', async () => {
    const { universe, ash } = await setUp()
    const clone = await cloneRemote(await addRemote(universe))
    await writeFile(join(clone, 'theirs.md'), '')
    await commitPaths(realExec, clone, 'Theirs', ['theirs.md'])
    await git(['push', '--quiet'], clone)
    await writeFile(join(universe.root, 'mine.md'), '')
    await commitPaths(realExec, universe.root, 'Mine', ['mine.md'])
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('has diverged from origin/main')
  })

  it('keeps the commit and says how to finish when publishing fails', async () => {
    const { universe, ash } = await setUp(scriptedNpm({ publishFails: true }))
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('but publishing failed')
    expect(result.stderr).toContain('E401')
    expect(result.stderr).toContain('run `ash publish`; it picks up')
    expect(await git(['log', '--format=%s', '-1'], universe.root)).toBe(
      'Ship @acme/smoke.hello@0.0.1',
    )
  })

  it.each([
    [['--major', '--minor'], 'pass only one of --major, --minor, --patch'],
    [['--scratch'], 'ash ship --scratch: not implemented yet'],
    [['smoke/hello'], 'write a block as library.block'],
  ])('refuses %j', async (argv, why) => {
    const { ash } = await setUp()
    const result = await ash('ship', ...argv)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
  })

  it('needs a workspace', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['ship'], { ...opts, cwd: await tempDir() })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash init`')
  })
})
