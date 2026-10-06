// Test helper, not a test: an app workspace for the commands that build or
// run the app in a capsule. Lives outside __tests__ so vitest does not
// collect it.

import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { realExec, updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir, testEnv } from '@ashlar/core/testing'
import type { Attach, AttachResult } from './attach.ts'
import { runAsh } from './test-context.ts'

export interface Attached {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  // Whether the capsule held the app when the script ran.
  readonly hadApp: boolean
}

// A committed git repo holding an app (build and deploy scripts, its
// lockfile) and a workspace whose default library is game, with one block,
// game.rules, linked into the app, and the harness lockfile. testEnv runs
// no tools, and pnpm installs nothing from a registry, so this needs no
// network. `ash` runs with an attach that records each script and ends as
// `endWith` says.
export async function makeAppWorkspace() {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['game'] })
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const cwd = await tempDir()
  const calls: Attached[] = []
  let result: AttachResult = { code: 0, stopped: false }
  const attach: Attach = async (command, args, opts) => {
    const hadApp = await access(join(opts.cwd, 'package.json')).then(
      () => true,
      () => false,
    )
    calls.push({ command, args, cwd: opts.cwd, hadApp })
    return result
  }
  const opts = { cwd, configDir, envs: [testEnv()], attach }
  const ash = (...argv: string[]) => runAsh(argv, opts)
  await writeFile(
    join(cwd, 'package.json'),
    `${JSON.stringify(
      {
        name: 'game',
        private: true,
        scripts: { build: 'node build.mjs', deploy: 'node deploy.mjs' },
      },
      null,
      2,
    )}\n`,
  )
  await writeFile(join(cwd, '.gitignore'), 'node_modules\ndist\n')
  await ash('init', '--library', 'game')
  await ash('create', 'node', '.rules')
  await ash('init')
  await realExec('pnpm', ['install', '--ignore-scripts'], { cwd })
  const git = async (...args: string[]) =>
    (await realExec('git', args, { cwd })).stdout.trim()
  await git('init', '--quiet', '--initial-branch=main')
  await git('add', '-A')
  await git('commit', '--quiet', '-m', 'app')
  return {
    universe,
    cwd,
    ash,
    git,
    calls,
    opts,
    endWith: (r: AttachResult) => void (result = r),
  }
}
