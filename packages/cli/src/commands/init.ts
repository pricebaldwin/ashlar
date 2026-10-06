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
import { reportAppLinks, reportLockfile } from '../harness-output.ts'

interface InitFlags {
  readonly library?: string
}

// Spec W1-W3, W7. The universe is the one `ash setup` recorded (V6, V7), so
// a workspace never has to be told where it is. `--library` sets the library
// `.block` means a block in (W2, U8), here or on a rerun. At a workspace
// root, it also brings the harness up to date and links the workspace's
// blocks into the app there, so rerunning it after create, add, or update is
// how an app sees new blocks.
export const initCommand = buildCommand({
  func(this: AshContext, flags: InitFlags) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const { workspace, created } = await initWorkspace({
        dir: this.cwd,
        universe,
        library: flags.library,
      })
      const { scope, library } = workspace.config
      write(
        this,
        created
          ? `Created a workspace for ${scope} at ${workspace.root}`
          : `Already a workspace for ${scope} at ${workspace.root}`,
      )
      if (library) {
        write(
          this,
          `Default library: ${library}, so .<block> means ${library}.<block>`,
        )
      }
      const harness = await refreshHarness({
        workspace,
        universe,
        envs: this.envs,
        registry: universeRegistry(universe, this.exec),
        exec: this.exec,
        frozen: this.ci,
      })
      report(this, harness)
      if (created) {
        write(
          this,
          `Next: ash create <template> ${library ? '' : '<library>'}.<block> (ash template list shows the templates)`,
        )
      }
    })
  },
  parameters: {
    flags: {
      library: {
        kind: 'parsed',
        parse: String,
        placeholder: 'library',
        brief:
          'Library a leading-dot block is in, so .hello means <library>.hello',
        optional: true,
      },
    },
  },
  docs: {
    brief:
      'Set up the current directory as a workspace, or bring its harness up to date',
  },
})

function report(ctx: AshContext, harness: RefreshedHarness): void {
  const { plan, installed, lockChanged, app, warnings } = harness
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
  for (const warning of warnings) write(ctx, `Warning: ${warning}`)
  reportLockfile(ctx, lockChanged)
  reportAppLinks(ctx, app)
}
