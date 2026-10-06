import { resolveUniverse, resolveWorkspace } from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { capsuleOptions, runCapsule } from '../capsule-output.ts'
import type { AshContext } from '../context.ts'
import { expected, resolvePath, write } from '../expected.ts'

interface AppRunFlags {
  readonly out?: string
}

// Spec A1-A5. Runs the app's own scripts, like deploy, in order, in a
// capsule: the files git would check out, installed frozen from both
// lockfiles, as CI runs them. Stops at the first script that fails. What a
// deploy does is the app's script's business; ash only makes the capsule.
export const appRunCommand = buildCommand({
  func(this: AshContext, flags: AppRunFlags, ...scripts: string[]) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      await runCapsule(
        this,
        capsuleOptions(this, {
          workspace,
          universe,
          scripts,
          ...(flags.out !== undefined && { out: resolvePath(this, flags.out) }),
        }),
      )
      write(this, `Ran ${scripts.join(', ')} in a capsule, as CI would.`)
    })
  },
  parameters: {
    flags: {
      out: {
        kind: 'parsed',
        parse: String,
        placeholder: 'dir',
        brief:
          'Keep the capsule at this directory: new, empty, or an earlier capsule',
        optional: true,
      },
    },
    positional: {
      kind: 'array',
      minimum: 1,
      parameter: {
        placeholder: 'script',
        brief: "Scripts from the app's package.json, run in order",
        parse: String,
      },
    },
  },
  docs: { brief: "Run the app's own scripts in a capsule, as CI would" },
})
