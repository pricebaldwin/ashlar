// Runs a kind's tasks for real on one block version, the way ship and
// publish do, in a temp directory removed when the test finishes. A helper
// for the kind tests, kept out of __tests__/ so vitest does not collect it.

import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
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

// Runs a kind's build and test tasks with an exec that only records, and
// reads every file the tasks wrote at the moment each tool would run. What a
// kind writes must stay byte for byte as it is within an env version (spec
// E3, E8), so the kind tests snapshot all of it.
export async function recordWrites(
  kind: string,
  blockFiles: Readonly<Record<string, string>>,
  manifest: Record<string, unknown>,
): Promise<{
  readonly calls: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly listing: readonly string[]
}> {
  const calls: string[] = []
  const files: Record<string, string> = {}
  const read = (dir: string, path: string) => readFile(join(dir, path), 'utf8')
  const readAll = async (dir: string, label: string) => {
    for (const name of (await readdir(dir)).sort()) {
      if (name === 'src' || name === 'package.json') continue
      files[`${label} ${name}`] = await read(dir, name)
    }
  }
  const exec: Exec = async (command, args, { cwd }) => {
    const tool = isAbsolute(command) ? relative(cwd, command) : command
    calls.push(`${tool} ${args.join(' ')}`)
    if (tool === 'pnpm') {
      files['install package.json'] = await read(cwd, 'package.json')
      await readAll(cwd, 'install')
    }
    if (tool.endsWith('tsc')) await readAll(cwd, 'compile')
    if (tool.endsWith('vitest')) await readAll(cwd, 'test')
    return { code: 0, stdout: '', stderr: '' }
  }
  const { run, workDir } = await buildOnce(kind, blockFiles, {
    manifest,
    tasks: buildAndTest(kind),
    exec,
  })
  await run
  files['published package.json'] = await read(workDir, 'package.json')
  return { calls, files, listing: (await readdir(workDir)).sort() }
}
