import {
  initWorkspace,
  refreshHarness,
  type RefreshedHarness,
  resolveUniverse,
  universeRegistry,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec W1-W3, W7. No flags: the universe is the one `ash setup` recorded
// (V6, V7), so a workspace never has to be told where it is. At a workspace
// root, it also brings the harness up to date and links the workspace's
// blocks into the app there, so rerunning it after create, add, or update is
// how an app sees new blocks.
export const initCommand = buildCommand({
  func(this: AshContext) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const { workspace, created } = await initWorkspace({
        dir: this.cwd,
        universe,
      })
      const { scope } = workspace.config
      write(
        this,
        created
          ? `Created a workspace for ${scope} at ${workspace.root}`
          : `Already a workspace for ${scope} at ${workspace.root}`,
      )
      const harness = await refreshHarness({
        workspace,
        universe,
        envs: this.envs,
        registry: universeRegistry(universe, this.exec),
        exec: this.exec,
      })
      report(this, harness)
      if (created) {
        write(
          this,
          'Next: ash create <template> <library>.<block> (ash template list shows the templates)',
        )
      }
    })
  },
  parameters: {},
  docs: {
    brief:
      'Set up the current directory as a workspace, or bring its harness up to date',
  },
})

function report(ctx: AshContext, harness: RefreshedHarness): void {
  const { plan, installed, app, warnings } = harness
  const n = plan.packages.length
  if (n > 0) {
    write(
      ctx,
      `Harness: ${n} block${n === 1 ? '' : 's'} in .ashlar/harness/, ${installed ? 'installed' : 'up to date'}`,
    )
  }
  for (const problem of [...plan.kindProblems, ...plan.problems]) {
    write(ctx, `  problem: ${problem}`)
  }
  for (const name of app?.added ?? []) {
    write(ctx, `Linked ${name} into package.json`)
  }
  for (const name of app?.removed ?? []) {
    write(ctx, `Unlinked ${name} from package.json`)
  }
  for (const name of app?.kept ?? []) {
    write(
      ctx,
      `Left ${name} in package.json as it is: the app depends on it some other way`,
    )
  }
  for (const warning of warnings) write(ctx, `Warning: ${warning}`)
  if ((app?.added.length ?? 0) + (app?.removed.length ?? 0) > 0) {
    write(ctx, 'Next: pnpm install, so the app sees the change')
  }
}
