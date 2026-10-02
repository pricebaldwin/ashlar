import { readFile, rm, writeFile } from 'node:fs/promises'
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
  writeVersion,
} from '@ashlar/core/testing'
import { ENV_DEFAULT_ID } from '@ashlar/env-default'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'
import {
  startRegistry,
  TEST_SCOPE,
  type TestRegistry,
} from '../test-registry.ts'

// git runs for real, and so does npm pack, which packs a build for blocks
// that pin it in the same ship; the rest of npm is scripted as a registry
// that starts empty.
function scriptedNpm(opts: { publishFails?: boolean } = {}) {
  const have: Record<string, string[]> = {}
  const published: string[] = []
  const exec: Exec = async (command, args, o) => {
    if (
      command !== 'npm' ||
      (args[0] === 'pack' && !args[1]?.startsWith('@'))
    ) {
      return realExec(command, args, o)
    }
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

  it('ships a change to a block that has shipped, as a bump from its base', async () => {
    const { opts, ash, published } = await setUp()
    await ash('create', 'node', 'smoke.hello')
    await ash('ship')
    const index = join(opts.cwd, 'blocks', 'smoke', 'hello', 'src', 'index.ts')
    await writeFile(index, 'export const v = 2\n')
    const result = await ash('ship', '--minor')
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain(
      `Verifying @acme/smoke.hello@0.1.0 (node, ${TEST_ENV_ID}), changed from 0.0.1\n`,
    )
    expect(published).toEqual([
      '@acme/smoke.hello@0.0.1',
      '@acme/smoke.hello@0.1.0',
    ])
    expect((await ash('ship')).stdout).toBe(
      'Nothing to ship: every block matches its base.\n',
    )
  })

  it('merges a change made on an older version, and stops on a conflict', async () => {
    const lines = (...l: string[]) => `${l.join('\n')}\n`
    const { opts, ash, published } = await setUp()
    const other = { ...opts, cwd: await tempDir() }
    const theirs = (...argv: string[]) => runAsh(argv, other)
    const index = (cwd: string) =>
      join(cwd, 'blocks', 'smoke', 'hello', 'src', 'index.ts')

    await ash('create', 'node', 'smoke.hello')
    await writeFile(index(opts.cwd), lines('a', 'b', 'c', 'd', 'e'))
    await ash('ship')
    await theirs('init')
    await theirs('add', 'smoke.hello')

    // They ship a change to the last line; we change the first.
    await writeFile(index(other.cwd), lines('a', 'b', 'c', 'd', 'E'))
    expect((await theirs('ship')).exitCode).toBe(0)
    await writeFile(index(opts.cwd), lines('A', 'b', 'c', 'd', 'e'))
    const merged = await ash('ship')
    expect(merged.stderr).toBe('')
    expect(merged.stdout).toContain(
      `Verifying @acme/smoke.hello@0.0.3 (node, ${TEST_ENV_ID}), your change from 0.0.1 merged onto 0.0.2\n`,
    )
    expect(await readFile(index(opts.cwd), 'utf8')).toBe(
      lines('A', 'b', 'c', 'd', 'E'),
    )
    expect((await theirs('ship')).stdout).toBe(
      'smoke.hello: unchanged since 0.0.2, and the universe has 0.0.3; ash update brings it there\nNothing to ship: every block matches its base.\n',
    )

    // Both change the middle line.
    await theirs('update')
    await writeFile(index(other.cwd), lines('A', 'b', 'theirs', 'd', 'E'))
    expect((await theirs('ship')).exitCode).toBe(0)
    await writeFile(index(opts.cwd), lines('A', 'b', 'ours', 'd', 'E'))
    const conflict = await ash('ship')
    expect(conflict.exitCode).toBe(1)
    expect(conflict.stderr).toContain(
      'Nothing shipped: merging your changes onto the newest versions conflicts, for smoke.hello onto 0.0.4 (src/index.ts).',
    )
    expect(await readFile(index(opts.cwd), 'utf8')).toContain(
      '<<<<<<< workspace\nours\n',
    )
    expect((await ash('ship')).stderr).toContain(
      'smoke.hello still has conflicts from merging onto 0.0.4, in src/index.ts',
    )
    await writeFile(index(opts.cwd), lines('A', 'b', 'both', 'd', 'E'))
    const resolved = await ash('ship')
    expect(resolved.stderr).toBe('')
    expect(resolved.stdout).toContain(
      `Verifying @acme/smoke.hello@0.0.5 (node, ${TEST_ENV_ID}), changed from 0.0.4\n`,
    )
    expect(published).toEqual([
      '@acme/smoke.hello@0.0.1',
      '@acme/smoke.hello@0.0.2',
      '@acme/smoke.hello@0.0.3',
      '@acme/smoke.hello@0.0.4',
      '@acme/smoke.hello@0.0.5',
    ])
  })

  it('ships new versions of the blocks that depend on a change', async () => {
    const { universe, opts, ash, published } = await setUp()
    await ash('create', 'node', 'smoke.hello')
    await ash('ship')
    const pins = (deps: Record<string, string>) => ({
      manifest: { dependencies: deps },
    })
    await writeVersion(universe, 'smoke', 'hello', '0.0.1-rc.1')
    await writeVersion(
      universe,
      'smoke',
      'card',
      '1.0.0',
      pins({ '@acme/smoke.hello': '0.0.1' }),
    )
    await writeVersion(
      universe,
      'smoke',
      'page',
      '1.0.0',
      pins({ '@acme/smoke.card': '1.0.0' }),
    )
    await writeVersion(
      universe,
      'smoke',
      'badge',
      '1.0.0',
      pins({ '@acme/smoke.hello': '0.0.1-rc.1' }),
    )
    await ash('add', 'smoke.card')
    const block = (b: string) => join(opts.cwd, 'blocks', 'smoke', b)
    await writeFile(join(block('card'), 'notes.md'), 'mine\n')
    await writeFile(
      join(block('hello'), 'src', 'index.ts'),
      'export const v = 2\n',
    )

    const result = await ash('ship', 'smoke.hello')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const lines = result.stdout.split('\n')
    expect(lines.slice(0, 3)).toEqual([
      '@acme/smoke.badge@1.0.0 stays pinned to @acme/smoke.hello@0.0.1-rc.1',
      'smoke.card in this workspace stays on 1.0.0 while this ship makes 1.0.1; ash update brings it there',
      `Verifying @acme/smoke.hello@0.0.2 (node, ${TEST_ENV_ID}), changed from 0.0.1`,
    ])
    expect(lines).toContain(
      `Verifying @acme/smoke.card@1.0.1 (node, ${TEST_ENV_ID}), a dependent, from 1.0.0, now pinning @acme/smoke.hello@0.0.2`,
    )
    expect(lines).toContain(
      `Verifying @acme/smoke.page@1.0.1 (node, ${TEST_ENV_ID}), a dependent, from 1.0.0, now pinning @acme/smoke.card@1.0.1`,
    )
    expect(published).toEqual(
      expect.arrayContaining([
        '@acme/smoke.hello@0.0.2',
        '@acme/smoke.card@1.0.1',
        '@acme/smoke.page@1.0.1',
      ]),
    )
    // The change to card in the workspace merges onto the new version.
    expect((await ash('update', 'smoke.card')).stdout).toBe(
      'smoke.card: merged your change onto 1.0.1, from 1.0.0\n',
    )

    // An unchanged copy that was already behind gets one note, not two.
    await rm(block('card'), { recursive: true })
    await ash('add', 'smoke.card@1.0.0')
    await writeFile(
      join(block('hello'), 'src', 'index.ts'),
      'export const v = 3\n',
    )
    const again = await ash('ship')
    expect(
      again.stdout
        .split('\n')
        .filter(
          (l) => l.includes('smoke.card in') || l.startsWith('smoke.card:'),
        ),
    ).toEqual([
      'smoke.card in this workspace stays on 1.0.0 while this ship makes 1.0.2; ash update brings it there',
    ])
  })

  it('stops before publishing when the push fails, leaving the workspace as it was', async () => {
    const npm = scriptedNpm()
    let reject = true
    const exec: Exec = async (command, args, o) =>
      reject &&
      command === 'git' &&
      args[0] === 'push' &&
      !args.includes('--set-upstream')
        ? {
            code: 1,
            stdout: '',
            stderr: ' ! [rejected]        HEAD -> main (fetch first)',
          }
        : npm.exec(command, args, o)
    const { universe, opts, ash, published } = await setUp({ ...npm, exec })
    await addRemote(universe)
    await ash('create', 'node', 'smoke.hello')
    const result = await ash('ship')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('shipped as commit')
    expect(result.stderr).toContain('the push to origin/main failed')
    expect(result.stderr).toContain('[rejected]')
    expect(result.stderr).toContain(
      `Nothing was published, and the workspace is as it was. Drop the commit (git reset --keep HEAD~1 in ${universe.root}) and rerun \`ash ship\``,
    )
    expect(published).toEqual([])
    const workspace = JSON.parse(
      await readFile(join(opts.cwd, '.ashlar', 'workspace.json'), 'utf8'),
    )
    expect(workspace.bases).toEqual({})

    // Following that advice ships it.
    await git(['reset', '--keep', 'HEAD~1'], universe.root)
    reject = false
    const again = await ash('ship')
    expect(again.stderr).toBe('')
    expect(again.exitCode).toBe(0)
    expect(published).toEqual(['@acme/smoke.hello@0.0.1'])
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

// The real thing: the default env's install, compile, and vitest, and npm
// and pnpm against a Verdaccio in this process.
describe('ash ship against a registry', () => {
  let registry: TestRegistry
  beforeAll(async () => {
    registry = await startRegistry()
  }, 60_000)
  afterAll(() => registry?.close())

  it('creates, ships, and publishes a block, then one that pins it', async () => {
    const universe = await makeUniverse({
      scope: TEST_SCOPE,
      registry: registry.url,
      env: ENV_DEFAULT_ID,
      libraries: ['ship'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const cwd = await tempDir()
    const ash = (...argv: string[]) => runAsh(argv, { cwd, configDir })
    expect((await ash('init')).exitCode).toBe(0)
    expect((await ash('create', 'node', 'ship.hello')).exitCode).toBe(0)

    const first = await ash('ship')
    expect(first.stderr).toBe('')
    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain('  install\n  compile\n  manifest\n  test\n')
    expect(first.stdout).toContain('Published 1 version.')
    expect(await registry.view(`${TEST_SCOPE}/ship.hello`)).toMatchObject({
      version: '0.0.1',
      ashlar: { kind: 'node', builtWith: ENV_DEFAULT_ID },
    })

    // Verifying it installs the pin from the registry.
    expect((await ash('create', 'node', 'ship.greet')).exitCode).toBe(0)
    const greet = join(cwd, 'blocks', 'ship', 'greet')
    const manifest = JSON.parse(
      await readFile(join(greet, 'package.json'), 'utf8'),
    )
    await writeFile(
      join(greet, 'package.json'),
      JSON.stringify({
        ...manifest,
        dependencies: { [`${TEST_SCOPE}/ship.hello`]: '0.0.1' },
      }),
    )
    await writeFile(
      join(greet, 'src', 'index.ts'),
      `import { hello } from '${TEST_SCOPE}/ship.hello'\nexport const greet = (): string => hello('universe')\n`,
    )
    await writeFile(
      join(greet, 'src', '__tests__', 'index.test.ts'),
      "import { expect, it } from 'vitest'\nimport { greet } from '../index.ts'\nit('greets', () => {\n  expect(greet()).toBe('Hello, universe')\n})\n",
    )
    const second = await ash('ship', 'ship.greet', '--minor')
    expect(second.stderr).toBe('')
    expect(second.exitCode).toBe(0)
    expect(await registry.view(`${TEST_SCOPE}/ship.greet`)).toMatchObject({
      version: '0.1.0',
      dependencies: { [`${TEST_SCOPE}/ship.hello`]: '0.0.1' },
    })
    expect((await ash('ship')).stdout).toBe(
      'Nothing to ship: every block matches its base.\n',
    )
  }, 300_000)

  it('ships blocks that pin each other in one ship, each built against the one before', async () => {
    const universe = await makeUniverse({
      scope: TEST_SCOPE,
      registry: registry.url,
      env: ENV_DEFAULT_ID,
      libraries: ['chain'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const cwd = await tempDir()
    const ash = (...argv: string[]) => runAsh(argv, { cwd, configDir })
    expect((await ash('init')).exitCode).toBe(0)
    const name = (b: string) => `${TEST_SCOPE}/chain.${b}`
    const write = async (block: string, pins: string[], source: string) => {
      expect((await ash('create', 'node', `chain.${block}`)).exitCode).toBe(0)
      const dir = join(cwd, 'blocks', 'chain', block)
      const manifest = JSON.parse(
        await readFile(join(dir, 'package.json'), 'utf8'),
      )
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          ...manifest,
          dependencies: Object.fromEntries(pins.map((p) => [name(p), '0.0.1'])),
        }),
      )
      await writeFile(join(dir, 'src', 'index.ts'), source)
      await writeFile(
        join(dir, 'src', '__tests__', 'index.test.ts'),
        "import { expect, it } from 'vitest'\nimport { v } from '../index.ts'\nit('has a', () => {\n  expect(v).toBe('from a')\n})\n",
      )
    }
    await write('c', ['b'], `export { v } from '${name('b')}'\n`)
    await write('b', ['a'], `export { v } from '${name('a')}'\n`)
    await write('a', [], "export const v: string = 'from a'\n")

    const result = await ash('ship')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const verified = result.stdout
      .split('\n')
      .filter((line) => line.startsWith('Verifying'))
    expect(verified).toEqual([
      `Verifying ${name('a')}@0.0.1 (node, ${ENV_DEFAULT_ID})`,
      `Verifying ${name('b')}@0.0.1 (node, ${ENV_DEFAULT_ID})`,
      `Verifying ${name('c')}@0.0.1 (node, ${ENV_DEFAULT_ID})`,
    ])
    expect(result.stdout).toContain('Published 3 versions.')
    expect(await registry.view(name('c'))).toMatchObject({
      version: '0.0.1',
      dependencies: { [name('b')]: '0.0.1' },
    })

    // A change to a that breaks b's test fails the whole ship.
    const a = join(cwd, 'blocks', 'chain', 'a', 'src', 'index.ts')
    const aTest = join(
      cwd,
      'blocks',
      'chain',
      'a',
      'src',
      '__tests__',
      'index.test.ts',
    )
    const aTestText = await readFile(aTest, 'utf8')
    await writeFile(a, "export const v: string = 'changed'\n")
    await writeFile(aTest, aTestText.replace("'from a'", "'changed'"))
    const broken = await ash('ship', 'chain.a')
    expect(broken.exitCode).toBe(1)
    expect(broken.stderr).toContain(`${name('b')}@0.0.2: test failed`)
    expect((await registry.view(name('a'))).version).toBe('0.0.1')

    // One that keeps v cascades to b and c, each built against the one
    // before it, none of them published yet.
    await writeFile(
      a,
      "export const v: string = 'from a'\nexport const w: number = 2\n",
    )
    await writeFile(aTest, aTestText)
    const cascade = await ash('ship', 'chain.a')
    expect(cascade.stderr).toBe('')
    expect(cascade.exitCode).toBe(0)
    expect(
      cascade.stdout.split('\n').filter((l) => l.startsWith('Verifying')),
    ).toEqual([
      `Verifying ${name('a')}@0.0.2 (node, ${ENV_DEFAULT_ID}), changed from 0.0.1`,
      `Verifying ${name('b')}@0.0.2 (node, ${ENV_DEFAULT_ID}), a dependent, from 0.0.1, now pinning ${name('a')}@0.0.2`,
      `Verifying ${name('c')}@0.0.2 (node, ${ENV_DEFAULT_ID}), a dependent, from 0.0.1, now pinning ${name('b')}@0.0.2`,
    ])
    expect(cascade.stdout).toContain('Published 3 versions.')
    expect(await registry.view(name('c'))).toMatchObject({
      version: '0.0.2',
      dependencies: { [name('b')]: '0.0.2' },
    })
    expect(await registry.view(name('b'))).toMatchObject({
      version: '0.0.2',
      dependencies: { [name('a')]: '0.0.2' },
    })
  }, 600_000)
})
