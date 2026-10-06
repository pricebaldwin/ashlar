import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { makeAppWorkspace } from '../test-app.ts'

describe('ash app run', () => {
  it("runs the app's scripts in order, in one capsule", async () => {
    const { ash, calls } = await makeAppWorkspace()
    const result = await ash('app', 'run', 'build', 'deploy')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const root = calls[0]!.cwd
    expect(calls).toEqual([
      { command: 'pnpm', args: ['run', 'build'], cwd: root, hadApp: true },
      { command: 'pnpm', args: ['run', 'deploy'], cwd: root, hadApp: true },
    ])
    expect(result.stdout).toContain(
      'Running build in the capsule\nRunning deploy in the capsule\nRan build, deploy in a capsule, as CI would.\n',
    )
  }, 120_000)

  it('stops at the first script that fails', async () => {
    const { ash, calls, endWith } = await makeAppWorkspace()
    endWith({ code: 1, stopped: false })
    const result = await ash('app', 'run', 'build', 'deploy')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('build failed (exit code 1).')
    expect(calls.map((c) => c.args[1])).toEqual(['build'])
  }, 120_000)

  it('refuses a script the app lacks before making a capsule', async () => {
    const { ash, calls } = await makeAppWorkspace()
    const result = await ash('app', 'run', 'build', 'release')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'The app\'s package.json has no "release" script.',
    )
    expect(result.stdout).not.toContain('Making a capsule')
    expect(calls).toEqual([])
  }, 120_000)

  it('keeps the capsule at --out', async () => {
    const { ash } = await makeAppWorkspace()
    const out = join(await tempDir(), 'out')
    const result = await ash('app', 'run', '--out', out, 'deploy')
    expect(result.stdout).toContain(`Kept the capsule at ${out}`)
    await access(join(out, '.ashlar', 'capsule.json'))
  }, 120_000)

  it('needs a script', async () => {
    const { ash } = await makeAppWorkspace()
    expect((await ash('app', 'run')).exitCode).not.toBe(0)
  }, 120_000)
})
