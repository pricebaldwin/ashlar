import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../env/index.ts'
import { realExec } from '../../exec/index.ts'
import {
  createLibrary,
  listBlockFiles,
  sameBlockFiles,
} from '../../library/index.ts'
import {
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '../../testing.ts'
import {
  addBlocks,
  checkNewBlock,
  createBlock,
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

  describe('with a default library', () => {
    it('records it after the scope', async () => {
      const universe = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
      const dir = await tempDir()
      const { workspace } = await initWorkspace({
        dir,
        universe,
        library: 'ui',
      })
      expect(workspace.config.library).toBe('ui')
      const file = await readFile(workspaceFile(dir), 'utf8')
      expect(Object.keys(JSON.parse(file))).toEqual([
        'scope',
        'library',
        'bases',
      ])
    })

    it('needs the library to exist, and writes nothing without it', async () => {
      const universe = await makeUniverse()
      const dir = await tempDir()
      await expect(
        initWorkspace({ dir, universe, library: 'ui' }),
      ).rejects.toThrow('no library named "ui"')
      await expect(readFile(workspaceFile(dir))).rejects.toThrow('ENOENT')
    })

    it('sets or changes it on a rerun, keeping bases and unknown keys', async () => {
      const universe = await makeUniverse({ libraries: ['ui', 'forms'] })
      const dir = await tempDir()
      const { workspace } = await initWorkspace({ dir, universe })
      await recordBases(workspace, { 'ui.button': '1.0.0' })
      const file = workspaceFile(dir)
      const raw = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({ ...raw, later: true }))

      const set = await initWorkspace({ dir, universe, library: 'ui' })
      expect(set.created).toBe(false)
      expect(set.workspace.config.library).toBe('ui')
      const changed = await initWorkspace({ dir, universe, library: 'forms' })
      expect(changed.workspace.config.library).toBe('forms')
      const kept = await initWorkspace({ dir, universe })
      expect(kept.workspace.config.library).toBe('forms')
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
        scope: '@test',
        library: 'forms',
        bases: { 'ui.button': '1.0.0' },
        later: true,
      })
    })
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
    await writeFile(file, '{"scope": "@test", "library": "UI", "bases": {}}')
    await expect(
      resolveWorkspace({ cwd: workspace.root, universe }),
    ).rejects.toThrow(`${file}: "library" must be a library name, like "ui"`)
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

describe('createBlock', () => {
  async function setUp() {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['smoke'],
    })
    const { workspace } = await initWorkspace({
      dir: await tempDir(),
      universe,
    })
    return { universe, workspace }
  }

  it('writes the kind template and a package.json with no version yet', async () => {
    const { universe, workspace } = await setUp()
    const created = await createBlock({
      workspace,
      universe,
      envs: [testEnv()],
      template: 'node',
      library: 'smoke',
      block: 'hello',
    })
    expect(created).toEqual({
      dir: join(workspace.root, 'blocks', 'smoke', 'hello'),
      name: '@acme/smoke.hello',
      kind: 'node',
      envId: TEST_ENV_ID,
      template: {
        source: 'env',
        name: 'node',
        kind: 'node',
        description: 'Runs no tools',
      },
    })
    expect(await listBlockFiles(created.dir)).toEqual([
      'package.json',
      'src/__tests__/index.test.ts',
      'src/index.ts',
    ])
    expect(
      JSON.parse(await readFile(join(created.dir, 'package.json'), 'utf8')),
    ).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.0',
      type: 'module',
      ashlar: { kind: 'node' },
    })
  })

  it("uses the env of the block's library when it sets its own", async () => {
    const { universe, workspace } = await setUp()
    await createLibrary({
      universe,
      name: 'legacy',
      env: 'other@1.0.0',
      exec: realExec,
    })
    const other: Env = { ...testEnv(), id: 'other@1.0.0' }
    const envs = [testEnv(), other]
    const target = await checkNewBlock({
      workspace,
      universe,
      envs,
      library: 'legacy',
      block: 'hello',
    })
    expect(target).toEqual({
      library: 'legacy',
      block: 'hello',
      key: 'legacy.hello',
      dir: join(workspace.root, 'blocks', 'legacy', 'hello'),
      name: '@acme/legacy.hello',
      env: other,
    })
    const created = await createBlock({
      workspace,
      universe,
      envs,
      template: 'node',
      library: 'legacy',
      block: 'hello',
    })
    expect(created.envId).toBe('other@1.0.0')
  })

  it('lists the templates when the template is unknown', async () => {
    const { universe, workspace } = await setUp()
    await expect(
      createBlock({
        workspace,
        universe,
        envs: [testEnv()],
        template: 'rust',
        library: 'smoke',
        block: 'hello',
      }),
    ).rejects.toThrow(`no template "rust" for ${TEST_ENV_ID}. There are: node.`)
  })

  it("copies a universe template's files and package.json fields as they are", async () => {
    const { universe, workspace } = await setUp()
    const template = join(universe.root, '_templates', 'greeter')
    await mkdir(join(template, 'src'), { recursive: true })
    await writeFile(
      join(template, 'ashlar.template.json'),
      JSON.stringify({ kind: 'node', description: 'Greets' }),
    )
    await writeFile(
      join(template, 'package.json'),
      JSON.stringify({
        name: '@acme/smoke.old',
        version: '1.0.0',
        description: 'greets people',
        dependencies: { 'left-pad': '1.3.0' },
        ashlar: { kind: 'shared', builtWith: 'old@1.0.0' },
      }),
    )
    await writeFile(join(template, 'src', 'index.ts'), '// @acme/smoke.old\n')
    const created = await createBlock({
      workspace,
      universe,
      envs: [testEnv()],
      template: 'greeter',
      library: 'smoke',
      block: 'hello',
    })
    expect(created.kind).toBe('node')
    expect(created.template).toMatchObject({
      source: 'universe',
      dir: template,
    })
    expect(await listBlockFiles(created.dir)).toEqual([
      'package.json',
      'src/index.ts',
    ])
    expect(await readFile(join(created.dir, 'src', 'index.ts'), 'utf8')).toBe(
      '// @acme/smoke.old\n',
    )
    expect(
      JSON.parse(await readFile(join(created.dir, 'package.json'), 'utf8')),
    ).toEqual({
      name: '@acme/smoke.hello',
      version: '0.0.0',
      type: 'module',
      description: 'greets people',
      dependencies: { 'left-pad': '1.3.0' },
      ashlar: { kind: 'node' },
    })
  })

  it('needs the library to exist', async () => {
    const { universe, workspace } = await setUp()
    await expect(
      createBlock({
        workspace,
        universe,
        envs: [testEnv()],
        template: 'node',
        library: 'ui',
        block: 'button',
      }),
    ).rejects.toThrow('no library named "ui"')
  })

  it('refuses a block the universe or the workspace already has', async () => {
    const { universe, workspace } = await setUp()
    const opts = {
      workspace,
      universe,
      envs: [testEnv()],
      template: 'node',
      library: 'smoke',
    }
    await writeVersion(universe, 'smoke', 'shipped', '1.0.0')
    await expect(createBlock({ ...opts, block: 'shipped' })).rejects.toThrow(
      'smoke.shipped already exists in the universe',
    )
    await createBlock({ ...opts, block: 'hello' })
    await expect(createBlock({ ...opts, block: 'hello' })).rejects.toThrow(
      'smoke.hello already exists in this workspace',
    )
  })
})

describe('addBlocks', () => {
  it("adds each block's newest version as it is and records the bases", async () => {
    const universe = await makeUniverse({ libraries: ['ui'] })
    await writeVersion(universe, 'ui', 'button', '1.9.0')
    const newest = await writeVersion(universe, 'ui', 'button', '1.10.0', {
      files: { 'src/index.ts': 'export {}\n', '.cache/x': 'tool state' },
    })
    await writeVersion(universe, 'ui', 'card', '1.0.0')
    const { workspace } = await initWorkspace({
      dir: await tempDir(),
      universe,
    })
    const result = await addBlocks({
      workspace,
      universe,
      ref: { type: 'library', library: 'ui' },
    })
    expect(result.added.map((b) => [b.key, b.version.version])).toEqual([
      ['ui.button', '1.10.0'],
      ['ui.card', '1.0.0'],
    ])
    expect(result.skipped).toEqual([])
    expect(result.workspace.config.bases).toEqual({
      'ui.button': '1.10.0',
      'ui.card': '1.0.0',
    })
    const dir = join(workspace.root, 'blocks', 'ui', 'button')
    expect(await listBlockFiles(dir)).toEqual(['package.json', 'src/index.ts'])
    expect(await sameBlockFiles(dir, newest)).toBe(true)
  })
})
