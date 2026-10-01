import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeUniverse, tempDir } from '../../testing.ts'
import {
  initWorkspace,
  listWorkspaceBlocks,
  recordBases,
  resolveWorkspace,
  workspaceFile,
} from '../index.ts'

async function freshWorkspace(scope = '@test') {
  const universe = await makeUniverse({ scope })
  const dir = await tempDir()
  const { workspace } = await initWorkspace({ dir, universe })
  return { universe, workspace }
}

describe('initWorkspace', () => {
  it('records the universe scope and no bases', async () => {
    const { workspace } = await freshWorkspace('@acme')
    expect(
      JSON.parse(await readFile(workspaceFile(workspace.root), 'utf8')),
    ).toEqual({ scope: '@acme', bases: {} })
  })

  it('changes nothing when rerun at the workspace root', async () => {
    const { universe, workspace } = await freshWorkspace()
    await recordBases(workspace, { 'ui.button': '1.0.0' })
    const again = await initWorkspace({ dir: workspace.root, universe })
    expect(again.created).toBe(false)
    expect(again.workspace.config.bases).toEqual({ 'ui.button': '1.0.0' })
  })

  it('refuses inside a universe', async () => {
    const universe = await makeUniverse()
    await expect(
      initWorkspace({ dir: join(universe.root, '_scratch'), universe }),
    ).rejects.toThrow(`is inside the universe at ${universe.root}`)
  })

  it('refuses inside another workspace', async () => {
    const { universe, workspace } = await freshWorkspace()
    const nested = join(workspace.root, 'app')
    await mkdir(nested)
    await expect(initWorkspace({ dir: nested, universe })).rejects.toThrow(
      `is inside the workspace at ${workspace.root}`,
    )
  })

  it('refuses a directory that already has a blocks/', async () => {
    const universe = await makeUniverse()
    const dir = await tempDir()
    await mkdir(join(dir, 'blocks'))
    await expect(initWorkspace({ dir, universe })).rejects.toThrow(
      'already has a blocks/ directory',
    )
  })
})

describe('resolveWorkspace', () => {
  it('walks up from inside a block', async () => {
    const { universe, workspace } = await freshWorkspace()
    const deep = join(workspace.root, 'blocks', 'ui', 'button', 'src')
    await mkdir(deep, { recursive: true })
    expect((await resolveWorkspace({ cwd: deep, universe })).root).toBe(
      workspace.root,
    )
  })

  it('says to run ash init outside a workspace', async () => {
    const universe = await makeUniverse()
    await expect(
      resolveWorkspace({ cwd: await tempDir(), universe }),
    ).rejects.toThrow('not in a workspace: no .ashlar/ in')
  })

  it('refuses a workspace that belongs to another universe', async () => {
    const { workspace } = await freshWorkspace('@acme')
    const other = await makeUniverse({ scope: '@other' })
    await expect(
      resolveWorkspace({ cwd: workspace.root, universe: other }),
    ).rejects.toThrow('belongs to @acme, but the universe in use is @other')
  })

  it('names the file when workspace.json is broken', async () => {
    const { universe, workspace } = await freshWorkspace()
    const file = workspaceFile(workspace.root)
    await writeFile(file, '{"scope": "@test", "bases": {"ui/button": "1.0.0"}}')
    await expect(
      resolveWorkspace({ cwd: workspace.root, universe }),
    ).rejects.toThrow(`${file}: "bases": "ui/button" is not library.block`)
    await writeFile(file, '{ nope')
    await expect(
      resolveWorkspace({ cwd: workspace.root, universe }),
    ).rejects.toThrow(`${file} is not valid JSON`)
  })
})

describe('workspace blocks', () => {
  it('lists blocks/<library>/<block>/ sorted, skipping dot entries', async () => {
    const { workspace } = await freshWorkspace()
    for (const path of ['ui/card', 'ui/button', 'data/slice', 'ui/.cache']) {
      await mkdir(join(workspace.root, 'blocks', path), { recursive: true })
    }
    await writeFile(join(workspace.root, 'blocks', '.DS_Store'), '')
    expect((await listWorkspaceBlocks(workspace)).map((b) => b.key)).toEqual([
      'data.slice',
      'ui.button',
      'ui.card',
    ])
  })

  it('has none before anything is created', async () => {
    const { workspace } = await freshWorkspace()
    expect(await listWorkspaceBlocks(workspace)).toEqual([])
  })

  it('refuses a directory name that is not a valid block name', async () => {
    const { workspace } = await freshWorkspace()
    await mkdir(join(workspace.root, 'blocks', 'ui', 'Button'), {
      recursive: true,
    })
    await expect(listWorkspaceBlocks(workspace)).rejects.toThrow(
      'are named with lowercase letters',
    )
  })

  it('records bases sorted, keeping other bases and unknown keys', async () => {
    const { workspace } = await freshWorkspace()
    const file = workspaceFile(workspace.root)
    await writeFile(
      file,
      JSON.stringify({
        scope: '@test',
        bases: { 'ui.card': '1.0.0' },
        note: 'kept',
      }),
    )
    const updated = await recordBases(workspace, { 'data.slice': '0.0.1' })
    expect(updated.config.bases).toEqual({
      'data.slice': '0.0.1',
      'ui.card': '1.0.0',
    })
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(Object.keys(raw.bases)).toEqual(['data.slice', 'ui.card'])
    expect(raw.note).toBe('kept')
  })
})
