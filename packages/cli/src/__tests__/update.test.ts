import { readFile, writeFile } from 'node:fs/promises'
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

const lines = (...l: string[]) => `${l.join('\n')}\n`

// smoke.hello 1.0.0 added to a workspace, then 1.0.1 shipped elsewhere,
// changing the last line.
async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const source = (last: string) => ({
    files: { 'src/index.ts': lines('// hello', 'a', 'b', 'c', last) },
  })
  await writeVersion(universe, 'smoke', 'hello', '1.0.0', source('end'))
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const opts = { cwd, configDir, envs: [testEnv()] }
  const ash = (...argv: string[]) => runAsh(argv, opts)
  expect((await ash('init')).exitCode).toBe(0)
  expect((await ash('add', 'smoke.hello')).exitCode).toBe(0)
  await writeVersion(universe, 'smoke', 'hello', '1.0.1', source('END'))
  const index = join(cwd, 'blocks', 'smoke', 'hello', 'src', 'index.ts')
  return { universe, opts, ash, index }
}

describe('ash update', () => {
  it('merges a change onto the newest version', async () => {
    const { ash, index } = await setUp()
    await writeFile(index, lines('// HELLO', 'a', 'b', 'c', 'end'))
    const result = await ash('update')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      'smoke.hello: merged your change onto 1.0.1, from 1.0.0\n',
    )
    expect(await readFile(index, 'utf8')).toBe(
      lines('// HELLO', 'a', 'b', 'c', 'END'),
    )
    expect((await ash('update', 'smoke')).stdout).toBe(
      'smoke.hello: already on its newest version, 1.0.1\n',
    )
  })

  it('stops on conflicts, and ship waits until they are resolved', async () => {
    const { ash, index } = await setUp()
    await writeFile(index, lines('// hello', 'a', 'b', 'c', 'End'))
    const result = await ash('update', 'smoke.hello')
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe(
      'smoke.hello: merged onto 1.0.1, from 1.0.0, with conflicts in src/index.ts\n',
    )
    expect(result.stderr).toContain(
      'Resolve the conflicts, marked <<<<<<< workspace, in smoke.hello.',
    )
    const ship = await ash('ship')
    expect(ship.exitCode).toBe(1)
    expect(ship.stderr).toContain(
      'smoke.hello still has conflicts from merging onto 1.0.1, in src/index.ts',
    )
    const again = await ash('update')
    expect(again.exitCode).toBe(1)
    expect(again.stdout).toBe(
      'smoke.hello: still has conflicts from merging onto 1.0.1, in src/index.ts\n',
    )
  })

  it('says when there is nothing to update', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['smoke'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const opts = { cwd: await tempDir(), configDir }
    await runAsh(['init'], opts)
    expect((await runAsh(['update'], opts)).stdout).toBe(
      'Nothing to update: this workspace has no blocks yet. Start one with `ash create` or `ash add`.\n',
    )
  })

  it.each([
    [['smoke.hello@1.0.1'], 'update moves blocks to their newest version'],
    [['smoke.nope'], 'smoke.nope is not in this workspace'],
  ])('refuses %j', async (argv, why) => {
    const { ash } = await setUp()
    const result = await ash('update', ...argv)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
  })

  it('needs a workspace', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['update'], { ...opts, cwd: await tempDir() })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash init`')
  })
})
