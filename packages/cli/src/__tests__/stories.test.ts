import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { realExec, updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir, testEnv } from '@ashlar/core/testing'
import { ENV_DEFAULT_ID } from '@ashlar/env-default'
import { describe, expect, it } from 'vitest'
import type { Attach, AttachResult } from '../attach.ts'
import { runAsh } from '../test-context.ts'

// A workspace on testEnv with stories: game.board has one, game.cell none.
// `ash` runs with an attach that records each call and ends as `result`
// says.
async function setUp(opts: { stories?: boolean } = {}) {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['game'] })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const envs = [testEnv({ stories: opts.stories ?? true })]
  const calls: { command: string; args: readonly string[]; cwd: string }[] = []
  let result: AttachResult = { code: 0, stopped: false }
  const attach: Attach = async (command, args, { cwd }) => {
    calls.push({ command, args, cwd })
    return result
  }
  const ash = (argv: string[], more: { interactive?: boolean } = {}) =>
    runAsh(argv, { cwd, configDir, envs, attach, ...more })
  expect((await ash(['init'])).exitCode).toBe(0)
  expect((await ash(['create', 'node', 'game.board'])).exitCode).toBe(0)
  expect((await ash(['create', 'node', 'game.cell'])).exitCode).toBe(0)
  const stories = join(cwd, 'blocks', 'game', 'board', 'stories')
  await mkdir(stories, { recursive: true })
  await writeFile(join(stories, 'board.stories.tsx'), '// stories\n')
  const preview = join(cwd, '.ashlar', 'harness', 'preview')
  return {
    cwd,
    ash,
    calls,
    preview,
    endWith: (r: AttachResult) => void (result = r),
  }
}

describe('ash stories', () => {
  it('serves the blocks with stories, naming those with none', async () => {
    const { ash, calls, preview } = await setUp()
    const result = await ash(['stories'])
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        'Installed the workspace harness.',
        'No stories yet: game.cell; add blocks/game/cell/stories/<name>.stories.tsx',
        'Preview: game.board',
        '',
      ].join('\n'),
    )
    expect(calls).toEqual([
      {
        command: join(preview, 'node_modules/.bin/preview'),
        args: ['serve', '--ci'],
        cwd: preview,
      },
    ])
  })

  it('passes the port, and asks for the CI mode only when not interactive', async () => {
    const { ash, calls } = await setUp()
    expect(
      (await ash(['stories', '--port', '6006'], { interactive: true }))
        .exitCode,
    ).toBe(0)
    expect(calls[0]?.args).toEqual(['serve', '--port=6006'])
  })

  it('ends with 0 when stopped by the user, and fails when the server does', async () => {
    const { ash, endWith } = await setUp()
    endWith({ code: 130, stopped: true })
    expect((await ash(['stories'])).exitCode).toBe(0)
    endWith({ code: 1, stopped: false })
    const failed = await ash(['stories'])
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain('Preview stopped with exit code 1')
  })

  it('builds a static site, and fails when the build does', async () => {
    const { cwd, ash, calls, endWith } = await setUp()
    const result = await ash(['stories', '--build', 'storybook-static'])
    expect(result.stderr).toBe('')
    const outDir = join(cwd, 'storybook-static')
    expect(calls[0]?.args).toEqual(['build', outDir])
    expect(result.stdout).toContain(`Wrote a static Preview to ${outDir}\n`)
    endWith({ code: 2, stopped: false })
    const failed = await ash(['stories', '--build', 'storybook-static'])
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain('Preview could not build (exit code 2)')
  })

  it('refuses an output directory a build would empty, before running anything', async () => {
    const { cwd, ash, calls } = await setUp()
    const result = await ash(['stories', '--build', 'blocks'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(`${join(cwd, 'blocks')} is in the blocks`)
    expect(calls).toEqual([])
  })

  it('refuses a bad port, and a port with --build', async () => {
    const { ash, calls } = await setUp()
    const zero = await ash(['stories', '--port', '0'])
    // Stricli's bad-argument code, which a shell sees as 252.
    expect(zero.exitCode).toBe(-4)
    expect(zero.stderr).toContain('give a number from 1 to 65535')
    const both = await ash(['stories', '--port', '6006', '--build', 'out'])
    expect(both.exitCode).toBe(1)
    expect(both.stderr).toContain('pass one of them')
    expect(calls).toEqual([])
  })

  it('has nothing to show while no block has a story, or keeps stories', async () => {
    const none = await setUp()
    await rm(join(none.cwd, 'blocks', 'game', 'board', 'stories'), {
      recursive: true,
    })
    const nothing = await none.ash(['stories'])
    expect(nothing.exitCode).toBe(1)
    expect(nothing.stdout).toContain(
      'No stories yet: game.board; add blocks/game/board/stories/<name>.stories.tsx\n',
    )
    expect(nothing.stderr).toContain(
      'No block in this workspace has a story yet',
    )
    expect(none.calls).toEqual([])

    const empty = await setUp({ stories: false })
    const result = await empty.ash(['stories'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'No block in this workspace is of a kind that keeps stories',
    )
    expect(empty.calls).toEqual([])
  })
})

describe('ash stories on env-default', () => {
  it('builds a real Storybook of the blocks with stories', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      libraries: ['game'],
      env: ENV_DEFAULT_ID,
    })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const cwd = await tempDir()
    // The real tool, with its output captured rather than shown.
    let output = ''
    const attach: Attach = async (command, args, opts) => {
      const { code, stdout, stderr } = await realExec(command, args, opts)
      output += stdout + stderr
      return { code, stopped: false }
    }
    const ash = (...argv: string[]) => runAsh(argv, { cwd, configDir, attach })
    expect((await ash('init')).exitCode).toBe(0)
    expect((await ash('create', 'react-client', 'game.board')).exitCode).toBe(0)
    const stories = join(cwd, 'blocks', 'game', 'board', 'stories')
    await mkdir(stories, { recursive: true })
    await writeFile(
      join(stories, 'board.stories.tsx'),
      [
        "import type { Meta, StoryObj } from '@storybook/react-vite'",
        "import { Greeting } from '../src/index.ts'",
        '',
        'export default { component: Greeting } satisfies Meta<typeof Greeting>',
        '',
        "export const Plain: StoryObj<typeof Greeting> = { args: { who: 'world' } }",
        '',
      ].join('\n'),
    )
    const result = await ash('stories', '--build', 'out')
    expect(result.stderr, output).toBe('')
    expect(result.stdout).toContain(
      `Wrote a static Storybook to ${join(cwd, 'out')}\n`,
    )
    const index = JSON.parse(
      await readFile(join(cwd, 'out', 'index.json'), 'utf8'),
    )
    // Titled by block, read from the block's own source.
    expect(index.entries['game-board-board--plain']).toMatchObject({
      title: 'game.board/board',
      importPath: '../../../blocks/game/board/stories/board.stories.tsx',
    })
  }, 300_000)
})
