// Making an app's capsule, saying what went into it, and running the app's
// scripts there, for `ash build` and `ash app run`. Not a command module
// itself.

import {
  type AppFiles,
  AshError,
  checkCapsule,
  type PrepareCapsuleOptions,
  prepareCapsule,
  removeCapsule,
  universeRegistry,
  type Universe,
  type Workspace,
} from '@ashlar/core'
import type { AshContext } from './context.ts'
import { write } from './expected.ts'

// The options core's capsule functions take, from what a command knows.
export function capsuleOptions(
  ctx: AshContext,
  opts: {
    readonly workspace: Workspace
    readonly universe: Universe
    readonly scripts: readonly string[]
    readonly out?: string
  },
): PrepareCapsuleOptions {
  return {
    ...opts,
    envs: ctx.envs,
    registry: universeRegistry(opts.universe, ctx.exec),
    exec: ctx.exec,
  }
}

// Makes the capsule, runs each script in it through the terminal, in order,
// stopping at the first that fails, and removes the capsule after unless it
// was made at --out. The scripts get ash's environment; .env files never
// reach the capsule, since git ignores them. `checked` is checkCapsule's
// result, when the command already has it.
export async function runCapsule(
  ctx: AshContext,
  opts: PrepareCapsuleOptions,
  checked?: AppFiles,
): Promise<void> {
  const files = checked ?? (await checkCapsule(opts))
  write(ctx, 'Making a capsule of the app')
  const capsule = await prepareCapsule(opts, files)
  try {
    write(ctx, `  at ${capsule.root}`)
    const { uncommitted, leftOut } = capsule.files
    if (uncommitted.length > 0) {
      write(
        ctx,
        `  with ${uncommitted.length} uncommitted file${uncommitted.length === 1 ? '' : 's'}, which CI won't have until committed: ${listed(uncommitted)}`,
      )
    }
    if (leftOut.length > 0) {
      write(
        ctx,
        `  without block files git ignores, which CI won't have either: ${listed(leftOut)}`,
      )
    }
    write(ctx, '  installed the harness and the app from their lockfiles')
    for (const run of capsule.runs) {
      write(ctx, `Running ${run.script} in the capsule`)
      const { code, stopped } = await ctx.attach(run.command, run.args, {
        cwd: run.cwd,
      })
      if (code !== 0 || stopped) {
        throw new AshError(
          `${run.script} ${stopped ? 'was stopped' : `failed (exit code ${code})`}. ${
            capsule.kept
              ? `The capsule is at ${capsule.root}.`
              : 'Rerun with --out <dir> to keep the capsule and look inside.'
          }`,
        )
      }
    }
    if (capsule.kept) write(ctx, `Kept the capsule at ${capsule.root}`)
  } finally {
    await removeCapsule(capsule)
  }
}

// Up to ten paths, then how many more.
function listed(paths: readonly string[]): string {
  const shown = paths.slice(0, 10).join(', ')
  return paths.length > 10 ? `${shown}, and ${paths.length - 10} more` : shown
}
