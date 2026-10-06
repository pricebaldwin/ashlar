import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { makeAppWorkspace } from '../test-app.ts'

const gone = (path: string) =>
  access(path).then(
    () => false,
    () => true,
  )

describe('ash build', () => {
  it('builds changed blocks as ship would, then the app in a capsule it removes after', async () => {
    const { ash, calls, git } = await makeAppWorkspace()
    const result = await ash('build')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const root = calls[0]!.cwd
    expect(calls).toEqual([
      { command: 'pnpm', args: ['run', 'build'], cwd: root, hadApp: true },
    ])
    expect(result.stdout).toContain(
      'Built @acme/game.rules@0.0.1 in isolation, as they would ship.',
    )
    expect(result.stdout).toContain(
      [
        'Making a capsule of the app',
        `  at ${root}`,
        '  installed the harness and the app from their lockfiles',
        'Running build in the capsule',
        'Built the app in a capsule, as CI would.',
        '',
      ].join('\n'),
    )
    expect(await gone(root)).toBe(true)
    expect(await git('status', '--porcelain')).toBe('')
  }, 120_000)

  it('builds uncommitted changes, and lists them', async () => {
    const { cwd, ash, calls } = await makeAppWorkspace()
    const index = join(cwd, 'blocks', 'game', 'rules', 'src', 'index.ts')
    await writeFile(index, '// changed\n')
    let seen = ''
    const result = await ash('build', '--out', join(await tempDir(), 'out'))
    seen = await readFile(
      join(calls[0]!.cwd, 'blocks', 'game', 'rules', 'src', 'index.ts'),
      'utf8',
    )
    expect(result.stdout).toContain(
      "  with 1 uncommitted file, which CI won't have until committed: blocks/game/rules/src/index.ts",
    )
    expect(seen).toBe('// changed\n')
  }, 120_000)

  it('keeps the capsule at --out', async () => {
    const { ash, calls } = await makeAppWorkspace()
    const out = join(await tempDir(), 'out')
    const result = await ash('build', '--out', out)
    expect(result.exitCode).toBe(0)
    expect(calls[0]!.cwd).toBe(out)
    expect(result.stdout).toContain(`Kept the capsule at ${out}`)
    await access(join(out, '.ashlar', 'capsule.json'))
  }, 120_000)

  it('fails when the build does, saying how to keep the capsule', async () => {
    const { ash, endWith } = await makeAppWorkspace()
    endWith({ code: 2, stopped: false })
    const failed = await ash('build')
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain(
      'build failed (exit code 2). Rerun with --out <dir> to keep the capsule and look inside.',
    )
    endWith({ code: 130, stopped: true })
    expect((await ash('build')).stderr).toContain('build was stopped.')
  }, 120_000)

  it('checks the app before building any block', async () => {
    const { cwd, ash, calls, git } = await makeAppWorkspace()
    await rm(join(cwd, 'pnpm-lock.yaml'))
    await git('rm', '--cached', '--quiet', 'pnpm-lock.yaml')
    const result = await ash('build')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'The app has no pnpm-lock.yaml, or git ignores it.',
    )
    expect(result.stdout).not.toContain('Verifying')
    expect(calls).toEqual([])
  }, 120_000)

  it('builds named blocks alone, and --fast type-checks in place', async () => {
    const { ash, calls } = await makeAppWorkspace()
    const named = await ash('build', '.rules')
    expect(named.stdout).toContain('Built @acme/game.rules@0.0.1 in isolation')
    expect(named.stdout).not.toContain('capsule')
    const fast = await ash('build', '--fast')
    expect(fast.stdout).toContain('Type-checked 1 block in place.')
    expect(calls).toEqual([])
  }, 120_000)

  it('refuses --out with named blocks, with --fast, or without an app to build', async () => {
    const { cwd, ash, calls } = await makeAppWorkspace()
    const out = join(await tempDir(), 'out')
    expect((await ash('build', '--out', out, '.rules')).stderr).toContain(
      'naming blocks builds only them',
    )
    expect((await ash('build', '--fast', '--out', out)).stderr).toContain(
      'which --fast never makes',
    )
    const manifest = join(cwd, 'package.json')
    const app = JSON.parse(await readFile(manifest, 'utf8'))
    await writeFile(manifest, JSON.stringify({ ...app, scripts: {} }))
    const noScript = await ash('build')
    expect(noScript.exitCode).toBe(0)
    expect(noScript.stdout).toContain(
      "The app's package.json has no build script, so only its blocks build.",
    )
    expect((await ash('build', '--out', out)).stderr).toContain(
      'there is no app to build here',
    )
    expect(calls).toEqual([])
  }, 120_000)
})
