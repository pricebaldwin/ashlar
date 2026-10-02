// Runs a kind's tasks for real on one block version, the way ship and
// publish do, in a temp directory removed when the test finishes. A helper
// for the kind tests, kept out of __tests__/ so vitest does not collect it.

import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Exec,
  listLibraries,
  listVersions,
  realExec,
  runPipeline,
  type Task,
} from '@ashlar/core'
import { makeUniverse, writeVersion } from '@ashlar/core/testing'
import { onTestFinished } from 'vitest'
import { ENV_DEFAULT_ID, envDefault } from './index.ts'

export async function buildOnce(
  kind: string,
  files: Readonly<Record<string, string>>,
  opts: {
    readonly manifest?: Record<string, unknown>
    // The kind's build tasks unless given.
    readonly tasks?: readonly Task[]
    readonly exec?: Exec
  } = {},
): Promise<{ run: Promise<void>; workDir: string }> {
  const universe = await makeUniverse({
    libraries: ['smoke'],
    env: ENV_DEFAULT_ID,
  })
  await writeVersion(universe, 'smoke', 'hello', '0.0.1', {
    kind,
    files,
    manifest: opts.manifest,
  })
  const [block] = await listVersions(universe, await listLibraries(universe))
  const workDir = await mkdtemp(join(tmpdir(), `ashlar-${kind}-kind-`))
  // Each build installs a node_modules; do not leave them in tmp.
  onTestFinished(() => rm(workDir, { recursive: true, force: true }))
  await cp(block!.dir, workDir, { recursive: true })
  const run = runPipeline(
    opts.tasks ?? envDefault.kinds[kind]!.build,
    {
      block: block!,
      envId: ENV_DEFAULT_ID,
      workDir,
      registries: universe.config.registries,
      exec: opts.exec ?? realExec,
    },
    () => {},
  )
  return { run, workDir }
}

// A kind's build and test tasks, in the order ship runs them.
export function buildAndTest(kind: string): readonly Task[] {
  const { build, test } = envDefault.kinds[kind]!
  return [...build, ...test]
}
