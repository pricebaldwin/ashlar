import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLibrary, realExec, updateUserConfig } from '@ashlar/core'
import {
  makeUniverse,
  TEST_ENV_ID,
  tempDir,
  testEnv,
} from '@ashlar/core/testing'
import { ENV_DEFAULT_ID, envDefault } from '@ashlar/env-default'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

// From a directory that is not a workspace: listing needs only the universe.
async function setUp() {
  const universe = await makeUniverse({
    scope: '@acme',
    env: ENV_DEFAULT_ID,
    libraries: ['smoke'],
  })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  return { universe, opts: { cwd: await tempDir(), configDir } }
}

describe('ash template list', () => {
  it("lists the templates of the universe's env, one per kind", async () => {
    const { opts } = await setUp()
    const result = await runAsh(['template', 'list'], opts)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      `Templates from ${ENV_DEFAULT_ID}, the universe's env, one per kind:

  node          Code that runs on Node 24
  shared        Code that runs anywhere, so any other kind can use it
  react-client  React components for the browser

Create a block with ash create <template> <library>.<block>, or leave out the template to pick one.
Make a template from a workspace block with ash template create <name> --from <library>.<block>.
`,
    )
  })

  it("lists a library's own env when it sets one", async () => {
    const { universe, opts } = await setUp()
    await createLibrary({
      universe,
      name: 'legacy',
      env: TEST_ENV_ID,
      exec: realExec,
    })
    const result = await runAsh(['template', 'list', 'legacy'], {
      ...opts,
      envs: [envDefault, testEnv()],
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      `Templates for library legacy, from ${TEST_ENV_ID}, one per kind:\n\n  node  Runs no tools\n`,
    )
  })

  it("lists the universe's own templates, and says which this env can't use", async () => {
    const { universe, opts } = await setUp()
    for (const [name, kind] of [
      ['card', 'react-client'],
      ['legacy', 'cobol'],
    ]) {
      const dir = join(universe.root, '_templates', name!)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, 'ashlar.template.json'),
        JSON.stringify({ kind, description: `A ${name}` }),
      )
    }
    const result = await runAsh(['template', 'list'], opts)
    expect(result.exitCode).toBe(0)
    expect(result.stdout)
      .toContain(`  react-client  React components for the browser

The universe's own, in _templates/:

  card          A card (react-client)

Not offered here, since ${ENV_DEFAULT_ID} has no such kind: legacy (cobol)
`)
  })

  it('needs the library to exist', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['template', 'list', 'nope'], opts)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('no library named "nope"')
  })
})

describe('ash template create', () => {
  // A workspace with smoke.hello, made from the test env's node template.
  async function inWorkspace() {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['smoke'],
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const opts = { cwd: await tempDir(), configDir, envs: [testEnv()] }
    expect((await runAsh(['init'], opts)).exitCode).toBe(0)
    const created = await runAsh(['create', 'node', 'smoke.hello'], opts)
    expect(created.exitCode).toBe(0)
    return { universe, opts }
  }

  it('makes a template from a workspace block, and create uses it', async () => {
    const { universe, opts } = await inWorkspace()
    const dir = join(universe.root, '_templates', 'greeter')
    const result = await runAsh(
      [
        'template',
        'create',
        'greeter',
        '--from',
        'smoke.hello',
        '--description',
        'Greets people',
      ],
      opts,
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      `Created template greeter from smoke.hello (node) at ${dir}\nUse it with ash create greeter <library>.<block>\n`,
    )
    expect(
      JSON.parse(await readFile(join(dir, 'ashlar.template.json'), 'utf8')),
    ).toEqual({ kind: 'node', description: 'Greets people' })
    const made = await runAsh(['create', 'greeter', 'smoke.other'], opts)
    expect(made.exitCode).toBe(0)
    expect(made.stdout).toContain('(greeter template, node,')
  })

  it('replaces a template only with --replace', async () => {
    const { opts } = await inWorkspace()
    const argv = [
      'template',
      'create',
      'greeter',
      '--from',
      'smoke.hello',
      '--description',
      'Greets people',
    ]
    expect((await runAsh(argv, opts)).exitCode).toBe(0)
    const again = await runAsh(argv, opts)
    expect(again.exitCode).toBe(1)
    expect(again.stderr).toContain('Pass --replace to overwrite it.')
    const same = await runAsh([...argv, '--replace'], opts)
    expect(same.exitCode).toBe(0)
    expect(same.stdout).toContain(
      'already matches smoke.hello, so nothing changed',
    )
    const replaced = await runAsh(
      [...argv.slice(0, -1), 'Says hello', '--replace'],
      opts,
    )
    expect(replaced.exitCode).toBe(0)
    expect(replaced.stdout).toContain('Replaced template greeter')
  })

  it("refuses a kind's name before asking anything", async () => {
    const { opts } = await inWorkspace()
    const result = await runAsh(['template', 'create', 'node'], {
      ...opts,
      interactive: true,
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(`"node" is a kind of ${TEST_ENV_ID}`)
  })

  it('names the missing flags when not interactive', async () => {
    const { opts } = await inWorkspace()
    const fromless = await runAsh(['template', 'create', 'greeter'], opts)
    expect(fromless.exitCode).toBe(1)
    expect(fromless.stderr).toContain(
      '--from is required when not running interactively',
    )
    const described = await runAsh(
      ['template', 'create', 'greeter', '--from', 'smoke.hello'],
      opts,
    )
    expect(described.exitCode).toBe(1)
    expect(described.stderr).toContain(
      '--description is required when not running interactively',
    )
  })

  it('asks again until the block is in the workspace and there is a description', async () => {
    const { opts } = await inWorkspace()
    const result = await runAsh(['template', 'create', 'greeter'], {
      ...opts,
      interactive: true,
      answers: [
        'smoke',
        'smoke.hello@1.0.0',
        'smoke.nope',
        'smoke.hello',
        '',
        'Greets people',
      ],
    })
    expect(result.exitCode).toBe(0)
    expect(result.rejected).toEqual([
      '"smoke" is a library. Name one of its blocks, as smoke.<block>.',
      '"smoke.hello@1.0.0": a template is made from the block in this workspace, so leave off @1.0.0',
      'smoke.nope is not in this workspace. Start it with `ash create`.',
      'Enter one line on what the template is for',
    ])
  })

  it('needs a workspace', async () => {
    const { opts } = await inWorkspace()
    const result = await runAsh(
      ['template', 'create', 'greeter', '--from', 'smoke.hello'],
      { ...opts, cwd: await tempDir() },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Run `ash init`')
  })
})
