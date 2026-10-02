import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir } from '@ashlar/core/testing'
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
})
