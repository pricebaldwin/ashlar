import { access, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AshError } from '../../errors.ts'
import { realExec } from '../../exec/index.ts'
import { listLibraries, listVersions } from '../../library/index.ts'
import type { Task } from '../../pipeline/index.ts'
import { makeUniverse, writeVersion } from '../../testing.ts'
import { runIsolated } from '../index.ts'

async function oneVersion() {
  const universe = await makeUniverse({ libraries: ['ui'] })
  const dir = await writeVersion(universe, 'ui', 'button', '1.0.0', {
    files: { 'src/index.ts': 'export {}' },
  })
  await mkdir(join(dir, 'dist'))
  await writeFile(join(dir, 'dist', 'old.js'), '')
  await mkdir(join(dir, 'node_modules'))
  const [block] = await listVersions(universe, await listLibraries(universe))
  return { universe, block: block! }
}

describe('runIsolated', () => {
  it('runs tasks on a private copy without build output or installs, then removes it', async () => {
    const { universe, block } = await oneVersion()
    const seen: { dir: string; files: string[] }[] = []
    const look: Task = {
      name: 'look',
      async run(ctx) {
        seen.push({
          dir: ctx.workDir,
          files: (await readdir(ctx.workDir, { recursive: true })).sort(),
        })
      },
    }
    await runIsolated([look], {
      block,
      envId: 'e@1.0.0',
      registries: universe.config.registries,
      exec: realExec,
      onEvent: () => {},
    })
    expect(seen[0]!.dir).not.toContain(universe.root)
    expect(seen[0]!.files).toEqual(['package.json', 'src', 'src/index.ts'])
    await expect(access(seen[0]!.dir)).rejects.toThrow()
  })

  it('removes the copy when a task fails', async () => {
    const { universe, block } = await oneVersion()
    let workDir = ''
    const fail: Task = {
      name: 'test',
      async run(ctx) {
        workDir = ctx.workDir
        throw new AshError('1 test failed')
      },
    }
    await expect(
      runIsolated([fail], {
        block,
        envId: 'e@1.0.0',
        registries: universe.config.registries,
        exec: realExec,
        onEvent: () => {},
      }),
    ).rejects.toThrow('@test/ui.button@1.0.0: test failed: 1 test failed')
    await expect(access(workDir)).rejects.toThrow()
  })

  it('refuses a version directory carrying pnpm settings, running nothing', async () => {
    const { universe, block } = await oneVersion()
    await writeFile(join(block.dir, 'pnpm-workspace.yaml'), 'overrides: {}')
    const ran: string[] = []
    const look: Task = {
      name: 'look',
      async run() {
        ran.push('look')
      },
    }
    await expect(
      runIsolated([look], {
        block,
        envId: 'e@1.0.0',
        registries: universe.config.registries,
        exec: realExec,
        onEvent: () => {},
      }),
    ).rejects.toThrow("a block can't carry pnpm settings")
    expect(ran).toEqual([])
  })
})
