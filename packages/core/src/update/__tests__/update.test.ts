import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realExec } from '../../exec/index.ts'
import { sameBlockFiles } from '../../library/index.ts'
import { planShip } from '../../ship/index.ts'
import {
  fakeRegistry,
  makeUniverse,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import {
  addBlocks,
  createBlock,
  initWorkspace,
  loadWorkspace,
  type Workspace,
} from '../../workspace/index.ts'
import { updateBlocks } from '../index.ts'

const lines = (...l: string[]) => `${l.join('\n')}\n`

// smoke.hello at 1.0.0 in the universe and the workspace, then 1.0.1 in the
// universe, which changed the last line of src/index.ts.
async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const source = (last: string) => ({
    files: { 'src/index.ts': lines('// hello', 'a', 'b', 'c', last) },
  })
  await writeVersion(universe, 'smoke', 'hello', '1.0.0', source('end'))
  const { workspace: empty } = await initWorkspace({
    dir: await tempDir(),
    universe,
  })
  const { workspace } = await addBlocks({
    workspace: empty,
    universe,
    ref: { type: 'block', library: 'smoke', block: 'hello' },
  })
  const tip = await writeVersion(
    universe,
    'smoke',
    'hello',
    '1.0.1',
    source('END'),
  )
  const dir = join(workspace.root, 'blocks', 'smoke', 'hello')
  const index = join(dir, 'src', 'index.ts')
  const update = async (ws: Workspace = workspace) =>
    updateBlocks({
      workspace: await loadWorkspace(ws.root),
      universe,
      exec: realExec,
    })
  const plan = async () =>
    planShip({
      workspace: await loadWorkspace(workspace.root),
      universe,
      envs: [testEnv()],
      exec: realExec,
      registry: fakeRegistry({}),
      bump: 'patch',
    })
  return { universe, workspace, dir, index, tip, update, plan }
}

describe('updateBlocks', () => {
  it('moves an unchanged block onto the newest version as it is', async () => {
    const { workspace, dir, tip, update } = await setUp()
    const result = await update()
    expect(result.outcomes).toEqual([
      { key: 'smoke.hello', type: 'moved', from: '1.0.0', to: '1.0.1' },
    ])
    expect(await sameBlockFiles(dir, tip)).toBe(true)
    expect((await loadWorkspace(workspace.root)).config.bases).toEqual({
      'smoke.hello': '1.0.1',
    })
    expect((await update()).outcomes).toEqual([
      { key: 'smoke.hello', type: 'current', version: '1.0.1' },
    ])
  })

  it('merges a change onto the newest version, ready to ship from it', async () => {
    const { dir, index, update, plan } = await setUp()
    await writeFile(index, lines('// HELLO', 'a', 'b', 'c', 'end'))
    expect((await update()).outcomes).toEqual([
      { key: 'smoke.hello', type: 'merged', from: '1.0.0', to: '1.0.1' },
    ])
    expect(await readFile(index, 'utf8')).toBe(
      lines('// HELLO', 'a', 'b', 'c', 'END'),
    )
    expect(
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version,
    ).toBe('1.0.1')
    expect((await plan()).items.map((i) => [i.version, i.base])).toEqual([
      ['1.0.2', '1.0.1'],
    ])
  })

  it('leaves conflicts to resolve, and ship refuses until they are gone', async () => {
    const { workspace, index, update, plan } = await setUp()
    await writeFile(index, lines('// hello', 'a', 'b', 'c', 'End'))
    expect((await update()).outcomes).toEqual([
      {
        key: 'smoke.hello',
        type: 'conflicted',
        from: '1.0.0',
        to: '1.0.1',
        files: ['src/index.ts'],
      },
    ])
    const marked = await readFile(index, 'utf8')
    expect(marked).toContain('<<<<<<< workspace\nEnd\n')
    expect(marked).toContain('>>>>>>> smoke.hello@1.0.1 (universe)\n')
    expect((await loadWorkspace(workspace.root)).config).toMatchObject({
      bases: { 'smoke.hello': '1.0.1' },
      merging: {
        'smoke.hello': {
          from: '1.0.0',
          onto: '1.0.1',
          files: ['src/index.ts'],
        },
      },
    })

    // Until resolved, update changes nothing and ship refuses.
    expect((await update()).outcomes).toEqual([
      {
        key: 'smoke.hello',
        type: 'unresolved',
        onto: '1.0.1',
        files: ['src/index.ts'],
      },
    ])
    expect(await readFile(index, 'utf8')).toBe(marked)
    await expect(plan()).rejects.toThrow(
      'smoke.hello still has conflicts from merging onto 1.0.1, in src/index.ts. Resolve them, then ship.',
    )

    await writeFile(index, lines('// hello', 'a', 'b', 'c', 'Final'))
    expect((await plan()).items.map((i) => i.label)).toEqual([
      '@acme/smoke.hello@1.0.2',
    ])
    expect((await update()).outcomes).toEqual([
      { key: 'smoke.hello', type: 'current', version: '1.0.1' },
    ])
    expect(
      JSON.parse(
        await readFile(
          join(workspace.root, '.ashlar', 'workspace.json'),
          'utf8',
        ),
      ),
    ).toEqual({ scope: '@acme', bases: { 'smoke.hello': '1.0.1' } })
  })

  it('keeps a binary conflict unresolved until its sidecar is gone', async () => {
    const { universe, workspace, dir, update } = await setUp()
    const png = (n: number) => Buffer.from([0x89, 0, n])
    await writeVersion(universe, 'smoke', 'hello', '1.0.2', {
      files: {
        'src/index.ts': lines('// hello', 'a', 'b', 'c', 'END'),
        'logo.png': png(2),
      },
    })
    await writeFile(join(dir, 'logo.png'), png(1))
    const first = await update()
    expect(first.outcomes[0]).toMatchObject({
      type: 'conflicted',
      files: ['logo.png'],
    })
    const sidecar = join(dir, '.logo.png.from-1.0.2')
    expect(await readFile(sidecar)).toEqual(png(2))
    expect((await update()).outcomes[0]!.type).toBe('unresolved')
    await rm(sidecar)
    expect((await update(workspace)).outcomes[0]).toEqual({
      key: 'smoke.hello',
      type: 'current',
      version: '1.0.2',
    })
  })

  it('says a block with no base is new', async () => {
    const { universe, workspace, update } = await setUp()
    await createBlock({
      workspace,
      universe,
      envs: [testEnv()],
      template: 'node',
      library: 'smoke',
      block: 'fresh',
    })
    expect((await update()).outcomes).toEqual([
      { key: 'smoke.fresh', type: 'new' },
      { key: 'smoke.hello', type: 'moved', from: '1.0.0', to: '1.0.1' },
    ])
  })

  it('refuses a version', async () => {
    const { universe, workspace } = await setUp()
    await expect(
      updateBlocks({
        workspace,
        universe,
        exec: realExec,
        select: [
          { type: 'block', library: 'smoke', block: 'hello', version: '1.0.1' },
        ],
      }),
    ).rejects.toThrow(
      '"smoke.hello@1.0.1": update moves blocks to their newest version, so leave off @1.0.1',
    )
  })
})
