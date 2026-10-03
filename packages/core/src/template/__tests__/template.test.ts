import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../env/index.ts'
import { type Exec, realExec } from '../../exec/index.ts'
import { listBlockFiles } from '../../library/index.ts'
import {
  addRemote,
  cloneRemote,
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
} from '../../testing.ts'
import type { Universe } from '../../universe/index.ts'
import {
  createBlock,
  findWorkspaceBlock,
  initWorkspace,
} from '../../workspace/index.ts'
import {
  createTemplate,
  findTemplate,
  listUniverseTemplates,
  parseTemplateConfig,
  templatesFor,
} from '../index.ts'

async function writeTemplate(
  root: string,
  name: string,
  config: Record<string, unknown>,
): Promise<string> {
  const dir = join(root, '_templates', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'ashlar.template.json'), JSON.stringify(config))
  return dir
}

async function git(universe: Universe, args: string[]): Promise<string> {
  return (await realExec('git', args, { cwd: universe.root })).stdout
}

// A workspace with smoke.hello made from the test env's node template, plus
// a dependency, so a template made from it has package.json fields to keep.
async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const { workspace } = await initWorkspace({ dir: await tempDir(), universe })
  const envs: Env[] = [testEnv()]
  const created = await createBlock({
    workspace,
    universe,
    envs,
    template: 'node',
    library: 'smoke',
    block: 'hello',
  })
  const manifest = join(created.dir, 'package.json')
  const raw = JSON.parse(await readFile(manifest, 'utf8'))
  await writeFile(
    manifest,
    JSON.stringify({ ...raw, dependencies: { 'left-pad': '1.3.0' } }),
  )
  const from = await findWorkspaceBlock(workspace, 'smoke', 'hello')
  const opts = {
    universe,
    envs,
    name: 'greeter',
    from,
    description: 'Greets people',
    exec: realExec,
  }
  return { universe, workspace, envs, from, opts }
}

describe('parseTemplateConfig', () => {
  it('reads the kind and description', () => {
    expect(
      parseTemplateConfig({ kind: 'node', description: 'Greets' }, 'f'),
    ).toEqual({ kind: 'node', description: 'Greets' })
  })

  it.each([
    [[], 'expected a JSON object'],
    [{ description: 'Greets' }, '"kind" must name the kind'],
    [{ kind: 'node', description: ' ' }, '"description" must say in one line'],
  ])('refuses %j', (raw, why) => {
    expect(() => parseTemplateConfig(raw, 'f.json')).toThrow(`f.json: ${why}`)
  })
})

describe('listUniverseTemplates', () => {
  it('has none before any is made', async () => {
    expect(await listUniverseTemplates(await makeUniverse())).toEqual([])
  })

  it('lists _templates/<name>/ sorted, skipping dot entries', async () => {
    const universe = await makeUniverse()
    const b = await writeTemplate(universe.root, 'b', {
      kind: 'node',
      description: 'B',
    })
    const a = await writeTemplate(universe.root, 'a', {
      kind: 'shared',
      description: 'A',
    })
    await mkdir(join(universe.root, '_templates', '.a.old'))
    expect(await listUniverseTemplates(universe)).toEqual([
      {
        source: 'universe',
        name: 'a',
        dir: a,
        kind: 'shared',
        description: 'A',
      },
      { source: 'universe', name: 'b', dir: b, kind: 'node', description: 'B' },
    ])
  })

  it('refuses a directory that is not a template', async () => {
    const universe = await makeUniverse()
    await mkdir(join(universe.root, '_templates', 'empty'), { recursive: true })
    await expect(listUniverseTemplates(universe)).rejects.toThrow(
      'is not a template: it has no ashlar.template.json',
    )
    await mkdir(join(universe.root, '_templates', 'Bad'))
    await expect(listUniverseTemplates(universe)).rejects.toThrow(
      'templates are named with lowercase letters',
    )
  })
})

describe('templatesFor', () => {
  it("offers the env's kinds, then the universe's templates of a kind it has", async () => {
    const universe = await makeUniverse()
    await writeTemplate(universe.root, 'greeter', {
      kind: 'node',
      description: 'Greets',
    })
    await writeTemplate(universe.root, 'card', {
      kind: 'react-client',
      description: 'A card',
    })
    const env = testEnv()
    const { offered, unavailable } = await templatesFor(universe, env)
    expect(offered.map((t) => `${t.source}:${t.name}`)).toEqual([
      'env:node',
      'universe:greeter',
    ])
    expect(unavailable.map((t) => t.name)).toEqual(['card'])
    await expect(findTemplate(universe, env, 'card')).rejects.toThrow(
      `template card builds as kind "react-client", which ${TEST_ENV_ID} does not have`,
    )
    expect((await findTemplate(universe, env, 'greeter')).kind).toBe('node')
  })

  it("stops when a universe template has the name of one of the env's kinds", async () => {
    const universe = await makeUniverse()
    await writeTemplate(universe.root, 'node', {
      kind: 'node',
      description: 'Mine',
    })
    await expect(templatesFor(universe, testEnv())).rejects.toThrow(
      `"node" is both a kind of ${TEST_ENV_ID} and the universe's template`,
    )
  })
})

describe('createTemplate', () => {
  it('copies a workspace block into _templates/<name>/ and commits it', async () => {
    const { universe, opts } = await setUp()
    const created = await createTemplate(opts)
    const dir = join(universe.root, '_templates', 'greeter')
    expect(created).toMatchObject({
      source: 'universe',
      name: 'greeter',
      dir,
      kind: 'node',
      description: 'Greets people',
      status: 'added',
    })
    expect(await listBlockFiles(dir)).toEqual([
      'ashlar.template.json',
      'package.json',
      'src/__tests__/index.test.ts',
      'src/index.ts',
    ])
    expect(
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')),
    ).toEqual({ type: 'module', dependencies: { 'left-pad': '1.3.0' } })
    expect(
      JSON.parse(await readFile(join(dir, 'ashlar.template.json'), 'utf8')),
    ).toEqual({ kind: 'node', description: 'Greets people' })
    expect(await git(universe, ['log', '-1', '--format=%s'])).toBe(
      'Add template greeter\n',
    )
    expect(await git(universe, ['status', '--porcelain'])).toBe('')
  })

  it('leaves out package.json when the block has nothing but what create writes', async () => {
    const { universe, from, opts } = await setUp()
    await writeFile(
      join(from.dir, 'package.json'),
      JSON.stringify({
        name: '@acme/smoke.hello',
        version: '0.0.0',
        ashlar: { kind: 'node' },
      }),
    )
    await createTemplate(opts)
    await expect(
      access(join(universe.root, '_templates', 'greeter', 'package.json')),
    ).rejects.toThrow()
  })

  it.each([
    ['Greeter', 'is not a valid template name'],
    ['node', `"node" is a kind of ${TEST_ENV_ID}`],
  ])('refuses the name %s', async (name, why) => {
    const { opts } = await setUp()
    await expect(createTemplate({ ...opts, name })).rejects.toThrow(why)
  })

  it('refuses a template that exists, unless replacing it', async () => {
    const { universe, from, opts } = await setUp()
    await createTemplate(opts)
    await expect(createTemplate(opts)).rejects.toThrow(
      'template greeter already exists',
    )
    await writeFile(join(from.dir, 'src', 'index.ts'), '// changed\n')
    await rm(join(from.dir, 'src', '__tests__'), { recursive: true })
    const replaced = await createTemplate({ ...opts, replace: true })
    expect(replaced.status).toBe('replaced')
    const dir = join(universe.root, '_templates', 'greeter')
    expect(await listBlockFiles(dir)).toEqual([
      'ashlar.template.json',
      'package.json',
      'src/index.ts',
    ])
    expect(await readFile(join(dir, 'src', 'index.ts'), 'utf8')).toBe(
      '// changed\n',
    )
    expect(await git(universe, ['log', '-1', '--format=%s'])).toBe(
      'Replace template greeter\n',
    )
    expect(await git(universe, ['status', '--porcelain'])).toBe('')
    expect(await listUniverseTemplates(universe)).toHaveLength(1)
  })

  it('commits nothing when a replace would change nothing', async () => {
    const { universe, opts } = await setUp()
    await createTemplate(opts)
    const head = await git(universe, ['rev-parse', 'HEAD'])
    const again = await createTemplate({ ...opts, replace: true })
    expect(again.status).toBe('unchanged')
    expect(again.commit).toBeUndefined()
    expect(await git(universe, ['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(universe, ['status', '--porcelain'])).toBe('')
  })

  const failingCommit: Exec = async (command, args, opts) =>
    args.includes('commit')
      ? { code: 1, stdout: '', stderr: 'Author identity unknown' }
      : realExec(command, args, opts)

  it('leaves nothing behind when the commit fails', async () => {
    const { universe, opts } = await setUp()
    await expect(
      createTemplate({ ...opts, exec: failingCommit }),
    ).rejects.toThrow('Author identity unknown')
    expect(await listUniverseTemplates(universe)).toEqual([])
    expect(await git(universe, ['status', '--porcelain'])).toBe('')
    expect((await createTemplate(opts)).name).toBe('greeter')
  })

  it('puts the old template back when a replace fails to commit', async () => {
    const { universe, from, opts } = await setUp()
    await createTemplate(opts)
    const dir = join(universe.root, '_templates', 'greeter')
    const before = await listBlockFiles(dir)
    await writeFile(join(from.dir, 'src', 'extra.ts'), '// extra\n')
    await expect(
      createTemplate({ ...opts, replace: true, exec: failingCommit }),
    ).rejects.toThrow('Author identity unknown')
    expect(await listBlockFiles(dir)).toEqual(before)
    expect(await git(universe, ['status', '--porcelain'])).toBe('')
  })

  it('refuses a block whose kind no known env has', async () => {
    const { from, opts } = await setUp()
    await writeFile(
      join(from.dir, 'package.json'),
      JSON.stringify({
        name: '@acme/smoke.hello',
        version: '0.0.0',
        ashlar: { kind: 'rust' },
      }),
    )
    await expect(createTemplate(opts)).rejects.toThrow(
      'smoke.hello is kind "rust", which no env this ash knows has',
    )
  })

  it('pushes the template to the upstream', async () => {
    const { universe, opts } = await setUp()
    const remote = await addRemote(universe)
    await createTemplate(opts)
    const log = await realExec('git', ['log', '--format=%s', 'main'], {
      cwd: remote,
    })
    expect(log.stdout).toContain('Add template greeter')
  })

  it('pulls first, so a template someone else pushed is seen', async () => {
    const { universe, opts } = await setUp()
    const clone = await cloneRemote(await addRemote(universe))
    await createTemplate({ ...opts, universe: { ...universe, root: clone } })
    await expect(createTemplate(opts)).rejects.toThrow(
      'template greeter already exists',
    )
  })
})
