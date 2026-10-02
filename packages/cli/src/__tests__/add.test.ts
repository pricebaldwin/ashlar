import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { updateUserConfig } from '@ashlar/core'
import {
  makeUniverse,
  tempDir,
  testEnv,
  writeVersion,
} from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

// ui.button at 1.0.0 and 1.0.1, ui.card at 2.0.0, ui.chip only as a
// prerelease, and a workspace for the universe.
async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
  const files = (v: string) => ({ files: { 'src/index.ts': `// ${v}\n` } })
  await writeVersion(universe, 'ui', 'button', '1.0.0', files('1.0.0'))
  await writeVersion(universe, 'ui', 'button', '1.0.1', files('1.0.1'))
  await writeVersion(universe, 'ui', 'card', '2.0.0', files('2.0.0'))
  await writeVersion(universe, 'ui', 'chip', '0.1.0-rc.1')
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const opts = { cwd, configDir, envs: [testEnv()] }
  expect((await runAsh(['init'], opts)).exitCode).toBe(0)
  const ash = (...argv: string[]) => runAsh(argv, opts)
  const bases = async () =>
    JSON.parse(await readFile(join(cwd, '.ashlar', 'workspace.json'), 'utf8'))
      .bases
  return { universe, cwd, ash, bases }
}

describe('ash add', () => {
  it("copies a block's newest version as it is and records it as the base", async () => {
    const { universe, cwd, ash, bases } = await setUp()
    const result = await ash('add', 'ui.button')
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(
      'Added @acme/ui.button@1.0.1 at blocks/ui/button\nNext: make your changes, then ash ship\n',
    )
    const dir = join(cwd, 'blocks', 'ui', 'button')
    expect(await readFile(join(dir, 'src', 'index.ts'), 'utf8')).toBe(
      '// 1.0.1\n',
    )
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(
      await readFile(
        join(universe.root, 'ui', 'button', '1.0.1', 'package.json'),
        'utf8',
      ),
    )
    expect(await bases()).toEqual({ 'ui.button': '1.0.1' })
    expect((await ash('ship')).stdout).toBe(
      'Nothing to ship: every block matches its base.\n',
    )
  })

  it('adds an older version, saying a change has to merge onto the newest', async () => {
    const { ash, bases } = await setUp()
    const result = await ash('add', '@acme/ui.button@1.0.0')
    expect(result.stdout).toBe(
      'Added @acme/ui.button@1.0.0 at blocks/ui/button\n  The newest ui.button is 1.0.1: a change made here has to merge onto it.\nNext: make your changes, then ash ship\n',
    )
    expect(await bases()).toEqual({ 'ui.button': '1.0.0' })
  })

  it('adds the newest of every block in a library, leaving out what it has to', async () => {
    const { ash, bases } = await setUp()
    await ash('add', 'ui.card')
    const result = await ash('add', 'ui')
    expect(result.stdout).toBe(
      [
        'Added @acme/ui.button@1.0.1 at blocks/ui/button',
        'Left out ui.card: already in this workspace',
        'Left out ui.chip: has only prereleases; add one by version',
        'Next: make your changes, then ash ship',
        '',
      ].join('\n'),
    )
    expect(await bases()).toEqual({ 'ui.button': '1.0.1', 'ui.card': '2.0.0' })
  })

  it('adds a prerelease by version', async () => {
    const { ash, bases } = await setUp()
    expect((await ash('add', 'ui.chip@0.1.0-rc.1')).exitCode).toBe(0)
    expect(await bases()).toEqual({ 'ui.chip': '0.1.0-rc.1' })
  })

  it.each([
    [['ui.nope'], 'ui.nope is not in the universe'],
    [
      ['ui.button@2.0.0'],
      'ui.button has no version 2.0.0. It has 1.0.0, 1.0.1.',
    ],
    [
      ['ui.chip'],
      'ui.chip has only prereleases (0.1.0-rc.1). Add one by version, like ui.chip@0.1.0-rc.1.',
    ],
    [['nope'], 'no library named "nope"'],
    [['ui/button'], 'write a block as library.block'],
  ])('refuses %j', async (argv, why) => {
    const { ash, bases } = await setUp()
    const result = await ash('add', ...argv)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
    expect(await bases()).toEqual({})
  })

  it('refuses a block the workspace already has', async () => {
    const { cwd, ash } = await setUp()
    await mkdir(join(cwd, 'blocks', 'ui', 'button'), { recursive: true })
    const result = await ash('add', 'ui.button')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('ui.button is already in this workspace')
  })

  it('refuses a library with no blocks', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['empty'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const opts = { cwd: await tempDir(), configDir }
    await runAsh(['init'], opts)
    const result = await runAsh(['add', 'empty'], opts)
    expect(result.stderr).toContain('library empty has no blocks yet')
  })

  it('needs a workspace', async () => {
    const universe = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const result = await runAsh(['add', 'ui.button'], {
      cwd: await tempDir(),
      configDir,
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash init`')
  })
})
