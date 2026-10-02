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

Create a block with ash create <kind> <library>.<block>, or leave out the kind to pick one.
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

  it('needs the library to exist', async () => {
    const { opts } = await setUp()
    const result = await runAsh(['template', 'list', 'nope'], opts)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('no library named "nope"')
  })
})
