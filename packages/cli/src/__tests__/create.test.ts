import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { updateUserConfig } from '@ashlar/core'
import {
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
  writeVersion,
} from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

async function setUp() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['smoke'] })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const opts = { cwd, configDir, envs: [testEnv()] }
  expect((await runAsh(['init'], opts)).exitCode).toBe(0)
  return { universe, opts }
}

describe('ash create', () => {
  it('creates a block from its kind template, from anywhere in the workspace', async () => {
    const { opts } = await setUp()
    const nested = join(opts.cwd, 'notes')
    await mkdir(nested)
    const result = await runAsh(['create', 'node', 'smoke.hello'], {
      ...opts,
      cwd: nested,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      `Created @acme/smoke.hello at ../blocks/smoke/hello (node, ${TEST_ENV_ID})\nNext: write it and its tests, then ash ship\n`,
    )
    const manifest = JSON.parse(
      await readFile(
        join(opts.cwd, 'blocks', 'smoke', 'hello', 'package.json'),
        'utf8',
      ),
    )
    expect(manifest.name).toBe('@acme/smoke.hello')
  })

  it('accepts the full package name', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['create', 'node', '@acme/smoke.hello'], opts)
    expect(result.exitCode).toBe(0)
  })

  it.each([
    ['smoke', '"smoke" is a library. Name the new block as smoke.<block>.'],
    ['smoke.hello@1.0.0', 'ship assigns versions, so leave off @1.0.0'],
    ['smoke/hello', 'write a block as library.block, like smoke.hello'],
    ['@other/smoke.hello', "this universe's scope is @acme"],
  ])('refuses %s', async (block, why) => {
    const { opts } = await setUp()
    const result = await runAsh(['create', 'node', block], opts)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
  })

  it("creates .block in the workspace's default library", async () => {
    const { opts } = await setUp()
    expect((await runAsh(['init', '--library', 'smoke'], opts)).exitCode).toBe(
      0,
    )
    const result = await runAsh(['create', 'node', '.hello'], opts)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      'Created @acme/smoke.hello at blocks/smoke/hello',
    )
    // A lone .block is the block, as any argument with a dot is.
    const lone = await runAsh(['create', '.world'], opts)
    expect(lone.stderr).toContain('ash create <template> smoke.world')
  })

  it('refuses .block without a default library', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['create', 'node', '.hello'], opts)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      "a leading dot means a block in the workspace's default library, and there is none here",
    )
  })

  it("creates a block from one of the universe's templates", async () => {
    const { universe, opts } = await setUp()
    const template = join(universe.root, '_templates', 'greeter')
    await mkdir(join(template, 'src'), { recursive: true })
    await writeFile(
      join(template, 'ashlar.template.json'),
      JSON.stringify({ kind: 'node', description: 'Greets people' }),
    )
    await writeFile(join(template, 'src', 'index.ts'), '// greets\n')
    const result = await runAsh(['create', 'greeter', 'smoke.hello'], opts)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      `Created @acme/smoke.hello at blocks/smoke/hello (greeter template, node, ${TEST_ENV_ID})`,
    )
    expect(
      await readFile(
        join(opts.cwd, 'blocks', 'smoke', 'hello', 'src', 'index.ts'),
        'utf8',
      ),
    ).toBe('// greets\n')
    const templateless = await runAsh(['create', 'smoke.other'], opts)
    expect(templateless.stderr).toContain(
      `For ${TEST_ENV_ID} there are: node, greeter.`,
    )
  })

  it('asks the template when only the block is given', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['create', 'smoke.hello'], {
      ...opts,
      interactive: true,
      answers: ['node'],
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Created @acme/smoke.hello')
  })

  it('asks for the block, then the template, when given neither', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['create'], {
      ...opts,
      interactive: true,
      answers: ['smoke.hello', 'node'],
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Created @acme/smoke.hello')
  })

  it('asks for the block again until it can be created', async () => {
    const { universe, opts } = await setUp()
    await writeVersion(universe, 'smoke', 'shipped', '1.0.0')
    const result = await runAsh(['create', 'node'], {
      ...opts,
      interactive: true,
      answers: ['', 'smoke', 'ui.button', 'smoke.shipped', 'smoke.hello'],
    })
    expect(result.exitCode).toBe(0)
    expect(result.rejected).toEqual([
      'Enter the new block, like smoke.hello',
      '"smoke" is a library. Name the new block as smoke.<block>.',
      expect.stringContaining('no library named "ui"'),
      expect.stringContaining('smoke.shipped already exists in the universe'),
    ])
  })

  it('names what is missing when not interactive', async () => {
    const { opts } = await setUp()
    const templateless = await runAsh(['create', 'smoke.hello'], opts)
    expect(templateless.exitCode).toBe(1)
    expect(templateless.stderr).toContain(
      `the template is required when not running interactively: ash create <template> smoke.hello. For ${TEST_ENV_ID} there are: node.`,
    )
    for (const argv of [['create'], ['create', 'node']]) {
      const blockless = await runAsh(argv, opts)
      expect(blockless.exitCode).toBe(1)
      expect(blockless.stderr).toContain(
        'the block is required when not running interactively',
      )
    }
  })

  it('needs a workspace', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['create', 'node', 'smoke.hello'], {
      ...opts,
      cwd: await tempDir(),
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash init`')
  })
})
