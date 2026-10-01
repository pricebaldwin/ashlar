import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { addRemote, makeUniverse, tempDir } from '@ashlar/core/testing'
import { envDefault } from '@ashlar/env-default'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

describe('ash library create', () => {
  it('adds a library to the universe it is run inside', async () => {
    const universe = await makeUniverse({ scope: '@acme' })
    const nested = join(universe.root, '_scratch')
    const result = await runAsh(['library', 'create', 'ui'], { cwd: nested })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Created library ui at ../ui')
    expect(result.stdout).toContain('Its blocks publish as @acme/ui.<block>')
    expect(
      JSON.parse(
        await readFile(
          join(universe.root, 'ui', 'ashlar.library.json'),
          'utf8',
        ),
      ),
    ).toEqual({})
  })

  it('records an env override this ash knows', async () => {
    const universe = await makeUniverse()
    const result = await runAsh(
      ['library', 'create', 'ui', '--env', envDefault.id],
      {
        cwd: universe.root,
      },
    )
    expect(result.exitCode).toBe(0)
    expect(
      JSON.parse(
        await readFile(
          join(universe.root, 'ui', 'ashlar.library.json'),
          'utf8',
        ),
      ),
    ).toEqual({
      env: envDefault.id,
    })
  })

  it('rejects an env this ash cannot build with', async () => {
    const universe = await makeUniverse()
    const result = await runAsh(
      ['library', 'create', 'ui', '--env', '@acme/env@9.0.0'],
      {
        cwd: universe.root,
      },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('env @acme/env@9.0.0 is not available')
  })

  it('pushes to the upstream and says so last', async () => {
    const universe = await makeUniverse({ scope: '@acme' })
    await addRemote(universe)
    const result = await runAsh(['library', 'create', 'ui'], {
      cwd: universe.root,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n').at(-1)).toBe(
      'Pushed to origin/main',
    )
  })

  it('fails outside a universe', async () => {
    const cwd = join(await tempDir(), 'nowhere')
    await mkdir(cwd)
    const result = await runAsh(['library', 'create', 'ui'], { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'no universe is set up on this machine. Run `ash setup`',
    )
  })
})
