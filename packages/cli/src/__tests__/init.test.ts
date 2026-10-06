import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir, testEnv } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

async function setUp() {
  const universe = await makeUniverse({ scope: '@acme' })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  return { universe, configDir, cwd: await tempDir() }
}

describe('ash init', () => {
  it('makes the current directory a workspace for the universe in use', async () => {
    const { configDir, cwd } = await setUp()
    const result = await runAsh(['init'], { cwd, configDir })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      `Created a workspace for @acme at ${cwd}\nNext: ash create <template> <library>.<block> (ash template list shows the templates)\n`,
    )
    expect(
      JSON.parse(
        await readFile(join(cwd, '.ashlar', 'workspace.json'), 'utf8'),
      ),
    ).toEqual({ scope: '@acme', bases: {} })
  })

  it('reports an existing workspace instead of failing', async () => {
    const { configDir, cwd } = await setUp()
    await runAsh(['init'], { cwd, configDir })
    const result = await runAsh(['init'], { cwd, configDir })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`Already a workspace for @acme at ${cwd}\n`)
  })

  describe('--library', () => {
    async function withLibraries() {
      const universe = await makeUniverse({
        scope: '@acme',
        libraries: ['smoke', 'ui'],
      })
      const configDir = await tempDir()
      await updateUserConfig(configDir, { universe: universe.root })
      return { configDir, cwd: await tempDir() }
    }

    it('records a default library for .block', async () => {
      const opts = await withLibraries()
      const result = await runAsh(['init', '--library', 'smoke'], opts)
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe(
        `Created a workspace for @acme at ${opts.cwd}\nDefault library: smoke, so .<block> means smoke.<block>\nNext: ash create <template> .<block> (ash template list shows the templates)\n`,
      )
      expect(
        JSON.parse(
          await readFile(join(opts.cwd, '.ashlar', 'workspace.json'), 'utf8'),
        ),
      ).toEqual({ scope: '@acme', library: 'smoke', bases: {} })
    })

    it('sets or changes it in an existing workspace, and keeps it', async () => {
      const opts = await withLibraries()
      await runAsh(['init'], opts)
      await runAsh(['init', '--library', 'smoke'], opts)
      const changed = await runAsh(['init', '--library', 'ui'], opts)
      expect(changed.stdout).toBe(
        `Already a workspace for @acme at ${opts.cwd}\nDefault library: ui, so .<block> means ui.<block>\n`,
      )
      const rerun = await runAsh(['init'], opts)
      expect(rerun.stdout).toContain('Default library: ui')
    })

    it('needs the library to exist', async () => {
      const opts = await withLibraries()
      const result = await runAsh(['init', '--library', 'games'], opts)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('no library named "games"')
    })
  })

  it('refuses inside the universe', async () => {
    const { universe, configDir } = await setUp()
    const result = await runAsh(['init'], { cwd: universe.root, configDir })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('is inside the universe at')
  })

  it('refuses inside another workspace', async () => {
    const { configDir, cwd } = await setUp()
    await runAsh(['init'], { cwd, configDir })
    const nested = join(cwd, 'app')
    await mkdir(nested)
    const result = await runAsh(['init'], { cwd: nested, configDir })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(`is inside the workspace at ${cwd}`)
  })

  it('needs a universe to be set up', async () => {
    const result = await runAsh(['init'], { cwd: await tempDir() })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash setup`')
  })

  describe('in a workspace with an app', () => {
    // An app's package.json at the workspace root, and two blocks.
    async function withApp() {
      const universe = await makeUniverse({
        scope: '@acme',
        libraries: ['smoke'],
      })
      const configDir = await tempDir()
      await updateUserConfig(configDir, { universe: universe.root })
      const cwd = await tempDir()
      const opts = { cwd, configDir, envs: [testEnv()] }
      const ash = (...argv: string[]) => runAsh(argv, opts)
      await writeFile(
        join(cwd, 'package.json'),
        `${JSON.stringify({ name: 'game', private: true }, null, 2)}\n`,
      )
      await ash('init')
      return { cwd, ash, opts }
    }

    it('installs the harness and links the blocks into the app, once', async () => {
      const { cwd, ash } = await withApp()
      const created = await ash('create', 'node', 'smoke.hello')
      expect(created.stdout).toContain('Run ash init to link it into your app.')
      await ash('create', 'node', 'smoke.world')
      const first = await ash('init')
      expect(first.stderr).toBe('')
      expect(first.stdout).toBe(
        [
          `Already a workspace for @acme at ${cwd}`,
          'Harness: 2 blocks in .ashlar/harness/, installed',
          'Commit .ashlar/harness/pnpm-lock.yaml with your blocks, so CI installs the same versions',
          'Linked @acme/smoke.hello into package.json',
          'Linked @acme/smoke.world into package.json',
          'Next: pnpm install, so the app sees the change',
          '',
        ].join('\n'),
      )
      expect(
        JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')),
      ).toEqual({
        name: 'game',
        private: true,
        dependencies: {
          '@acme/smoke.hello': 'link:.ashlar/harness/packages/smoke.hello',
          '@acme/smoke.world': 'link:.ashlar/harness/packages/smoke.world',
        },
      })
      expect((await ash('init')).stdout).toBe(
        `Already a workspace for @acme at ${cwd}\nHarness: 2 blocks in .ashlar/harness/, up to date\n`,
      )
    }, 120_000)

    it('in CI, installs the harness only from its committed lockfile', async () => {
      const { cwd, ash, opts } = await withApp()
      await ash('create', 'node', 'smoke.hello')
      const ci = () => runAsh(['init'], { ...opts, ci: true })
      const missing = await ci()
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toContain(
        '.ashlar/harness/pnpm-lock.yaml is missing, and a frozen install needs it.',
      )

      // Made outside CI and committed; a fresh checkout has nothing installed.
      await ash('init')
      const harness = join(cwd, '.ashlar', 'harness')
      await rm(join(harness, 'node_modules'), { recursive: true })
      await rm(join(harness, 'state.json'))
      const fresh = await ci()
      expect(fresh.stderr).toBe('')
      expect(fresh.stdout).toContain(
        'Harness: 1 block in .ashlar/harness/, installed',
      )
      expect(fresh.stdout).not.toContain(
        'Commit .ashlar/harness/pnpm-lock.yaml',
      )
    }, 120_000)

    it('unlinks a block that is gone', async () => {
      const { cwd, ash } = await withApp()
      await ash('create', 'node', 'smoke.hello')
      await ash('init')
      await rm(join(cwd, 'blocks', 'smoke', 'hello'), { recursive: true })
      const result = await ash('init')
      expect(result.stdout).toContain(
        'Unlinked @acme/smoke.hello from package.json',
      )
      expect(
        JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')),
      ).toEqual({ name: 'game', private: true, dependencies: {} })
    }, 120_000)
  })
})
