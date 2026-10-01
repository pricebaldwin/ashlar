import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realExec, run } from '../../exec/index.ts'
import { commitPaths } from '../../git/index.ts'
import { addRemote, cloneRemote, makeUniverse } from '../../testing.ts'
import {
  pushUniverse,
  type SyncEvent,
  syncUniverse,
  UNIVERSE_FILE,
} from '../index.ts'

const git = (args: string[], cwd: string) => run(realExec, 'git', args, { cwd })

// Commits a file in a checkout and pushes it, as another machine would.
async function pushFrom(clone: string, path: string, text: string) {
  await mkdir(join(clone, path, '..'), { recursive: true })
  await writeFile(join(clone, path), text)
  await commitPaths(realExec, clone, `Change ${path}`, [path])
  await git(['push', '--quiet'], clone)
}

async function remoteLog(remote: string): Promise<string> {
  return (await git(['log', '--format=%s', 'main'], remote)).stdout
}

describe('syncUniverse', () => {
  it('acts locally when the universe has no upstream', async () => {
    const universe = await makeUniverse()
    const events: SyncEvent[] = []
    const synced = await syncUniverse(universe, {
      exec: realExec,
      paths: [],
      onEvent: (e) => events.push(e),
    })
    expect(synced.upstream).toBeUndefined()
    expect(synced.universe).toBe(universe)
    expect(events).toEqual([])
  })

  it('fast-forwards and rereads the config when the upstream is ahead', async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    const clone = await cloneRemote(await addRemote(universe))
    const config = JSON.parse(
      await readFile(join(clone, UNIVERSE_FILE), 'utf8'),
    )
    await pushFrom(
      clone,
      UNIVERSE_FILE,
      JSON.stringify({ ...config, publish: 'manual' }),
    )

    const events: SyncEvent[] = []
    const synced = await syncUniverse(universe, {
      exec: realExec,
      paths: ['ui'],
      onEvent: (e) => events.push(e),
    })
    expect(synced.upstream?.display).toBe('origin/main')
    expect(synced.universe.config.publish).toBe('manual')
    expect(events).toEqual([
      { type: 'pulled', upstream: 'origin/main', commits: 1 },
    ])
  })

  it('reports local commits the upstream lacks', async () => {
    const universe = await makeUniverse()
    await addRemote(universe)
    await writeFile(join(universe.root, 'notes.md'), 'local\n')
    await commitPaths(realExec, universe.root, 'Local note', ['notes.md'])
    const events: SyncEvent[] = []
    await syncUniverse(universe, {
      exec: realExec,
      paths: [],
      onEvent: (e) => events.push(e),
    })
    expect(events).toEqual([
      { type: 'unpushed', upstream: 'origin/main', commits: 1 },
    ])
  })

  it('refuses when the universe and its upstream have diverged', async () => {
    const universe = await makeUniverse()
    const clone = await cloneRemote(await addRemote(universe))
    await pushFrom(clone, 'remote.md', 'theirs\n')
    await writeFile(join(universe.root, 'local.md'), 'mine\n')
    await commitPaths(realExec, universe.root, 'Local', ['local.md'])
    await expect(
      syncUniverse(universe, { exec: realExec, paths: [] }),
    ).rejects.toThrow(
      'has diverged from origin/main (1 local, 1 remote commits). Reconcile it with git',
    )
  })

  it('refuses tracked changes in the config or the paths it will touch', async () => {
    const universe = await makeUniverse({ libraries: ['ui', 'data'] })
    const libFile = join(universe.root, 'ui', 'ashlar.library.json')
    await writeFile(libFile, '{"env":"@acme/env@1.0.0"}\n')
    await expect(
      syncUniverse(universe, { exec: realExec, paths: ['ui'] }),
    ).rejects.toThrow('uncommitted changes in ui/ashlar.library.json')

    await git(['checkout', '--', 'ui'], universe.root)
    await writeFile(join(universe.root, UNIVERSE_FILE), '{}\n')
    await expect(
      syncUniverse(universe, { exec: realExec, paths: ['ui'] }),
    ).rejects.toThrow(`uncommitted changes in ${UNIVERSE_FILE}`)
  })

  it('ignores untracked files and changes in libraries it will not touch', async () => {
    const universe = await makeUniverse({ libraries: ['ui', 'data'] })
    await writeFile(join(universe.root, 'ui', '.DS_Store'), '')
    await writeFile(join(universe.root, 'data', 'ashlar.library.json'), '{}\n ')
    await expect(
      syncUniverse(universe, { exec: realExec, paths: ['ui'] }),
    ).resolves.toBeTruthy()
  })
})

describe('pushUniverse', () => {
  it('pushes local commits to the upstream', async () => {
    const universe = await makeUniverse()
    const remote = await addRemote(universe)
    const { upstream } = await syncUniverse(universe, {
      exec: realExec,
      paths: [],
    })
    await writeFile(join(universe.root, 'notes.md'), 'local\n')
    await commitPaths(realExec, universe.root, 'Local note', ['notes.md'])
    const events: SyncEvent[] = []
    await pushUniverse(universe, {
      exec: realExec,
      upstream,
      onEvent: (e) => events.push(e),
    })
    expect(await remoteLog(remote)).toContain('Local note')
    expect(events).toEqual([{ type: 'pushed', upstream: 'origin/main' }])
  })

  it('does nothing without an upstream', async () => {
    const universe = await makeUniverse()
    await expect(
      pushUniverse(universe, { exec: realExec }),
    ).resolves.toBeUndefined()
  })

  it('fails with git’s reason when someone pushed first', async () => {
    const universe = await makeUniverse()
    const remote = await addRemote(universe)
    const { upstream } = await syncUniverse(universe, {
      exec: realExec,
      paths: [],
    })
    await pushFrom(await cloneRemote(remote), 'remote.md', 'theirs\n')
    await writeFile(join(universe.root, 'local.md'), 'mine\n')
    await commitPaths(realExec, universe.root, 'Local', ['local.md'])
    const pushed = pushUniverse(universe, { exec: realExec, upstream })
    await expect(pushed).rejects.toThrow('the push to origin/main failed')
    await expect(pushed).rejects.toThrow('rejected')
  })
})
