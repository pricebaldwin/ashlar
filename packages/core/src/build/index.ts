// Builds: the fast local build for development, and the isolated build that
// installs only a block's declared dependencies, which makes U2 checkable.
// The isolated run is here, shared by publish (build, push) and ship (build,
// test); the fast build runs in the workspace harness (harness/). Spec B1-B3,
// U1, U2.

import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import type { Exec } from '../exec/index.ts'
import { exists } from '../files.ts'
import {
  type BlockVersion,
  PNPM_SETTINGS_FILE,
  refusePnpmSettings,
} from '../library/index.ts'
import {
  type PipelineEvent,
  runPipeline,
  type Task,
} from '../pipeline/index.ts'

export interface RunIsolatedOptions {
  readonly block: BlockVersion
  readonly envId: string
  readonly registries: Readonly<Record<string, string>>
  readonly exec: Exec
  readonly onEvent: (event: PipelineEvent) => void
}

// Runs tasks on a private copy of a block version's directory, and removes
// the copy afterwards, whether they pass or not.
export async function runIsolated(
  tasks: readonly Task[],
  opts: RunIsolatedOptions,
): Promise<void> {
  const workDir = await isolate(opts.block.dir)
  try {
    await runPipeline(
      tasks,
      {
        block: opts.block,
        envId: opts.envId,
        workDir,
        registries: opts.registries,
        exec: opts.exec,
      },
      opts.onEvent,
    )
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

// Copies a version directory somewhere private, leaving out installed
// packages and a previous build's top-level dist/. Symlinks are copied as
// they are, not rewritten to point back into the universe. Ship never writes
// pnpm settings into a version directory, so one placed there by hand is
// refused before it can change the install.
export async function isolate(dir: string): Promise<string> {
  const settings = join(dir, PNPM_SETTINGS_FILE)
  if (await exists(settings)) refusePnpmSettings(settings)
  const workDir = await mkdtemp(join(tmpdir(), 'ashlar-'))
  await cp(dir, workDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const parts = relative(dir, src).split(sep)
      return parts[0] !== 'dist' && !parts.includes('node_modules')
    },
  })
  return workDir
}
