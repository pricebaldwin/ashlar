import {
  type AppFiles,
  AshError,
  appScripts,
  checkCapsule,
  hasApp,
  listWorkspaceBlocks,
  type PrepareCapsuleOptions,
  resolveUniverse,
  resolveWorkspace,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { capsuleOptions, runCapsule } from '../capsule-output.ts'
import type { AshContext } from '../context.ts'
import { expected, resolvePath, write } from '../expected.ts'
import { runVerify, verifyIsolated } from '../verify-output.ts'

interface BuildFlags {
  readonly fast?: boolean
  readonly out?: string
}

// Spec B1, B2, A1-A5. Builds what CI would: the changed blocks exactly as
// ship would make them, in isolation, and then, with no blocks named, the
// app at the workspace root, whose build script runs in a capsule made from
// the files git would check out, uncommitted ones included. The capsule's
// cheap checks come first, so a build fails in seconds when the app can't
// be built. With --fast, a quick type check of each block's source in place
// in the harness instead, which is not what ships.
export const buildBlocksCommand = buildCommand({
  func(this: AshContext, flags: BuildFlags, ...blocks: string[]) {
    if (flags.fast) {
      if (flags.out !== undefined) {
        return expected(async () => {
          throw new AshError(
            "--out keeps the app's capsule, which --fast never makes; pass one of them",
          )
        })
      }
      return runVerify(this, 'build', false, blocks)
    }
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      if (blocks.length > 0 && flags.out !== undefined) {
        throw new AshError(
          "--out keeps the app's capsule, and naming blocks builds only them; pass one of them",
        )
      }
      let app: PrepareCapsuleOptions | undefined
      let checked: AppFiles | undefined
      if (blocks.length === 0 && (await hasApp(workspace))) {
        if ((await appScripts(workspace)).includes('build')) {
          app = capsuleOptions(this, {
            workspace,
            universe,
            scripts: ['build'],
            ...(flags.out !== undefined && {
              out: resolvePath(this, flags.out),
            }),
          })
          checked = await checkCapsule(app)
        } else {
          write(
            this,
            "The app's package.json has no build script, so only its blocks build.",
          )
        }
      }
      if (flags.out !== undefined && !app) {
        throw new AshError(
          "--out keeps the app's capsule, and there is no app to build here",
        )
      }
      if (!app || (await listWorkspaceBlocks(workspace)).length > 0) {
        await verifyIsolated(this, 'build', { workspace, universe, blocks })
      }
      if (app) {
        await runCapsule(this, app, checked)
        write(this, 'Built the app in a capsule, as CI would.')
      }
    })
  },
  parameters: {
    flags: {
      fast: {
        kind: 'boolean',
        brief:
          "Type-check each block's source in place in the harness instead: quick, but not what ships",
        optional: true,
        withNegated: false,
      },
      out: {
        kind: 'parsed',
        parse: String,
        placeholder: 'dir',
        brief:
          "Keep the app's capsule, with what its build made, at this directory: new, empty, or an earlier capsule",
        optional: true,
      },
    },
    positional: {
      kind: 'array',
      parameter: {
        placeholder: 'block',
        brief:
          'Blocks (library.block) or libraries to build, without the app; every changed block and the app by default',
        parse: String,
      },
    },
  },
  docs: {
    brief:
      'Build what CI would: changed blocks as ship makes them, then the app in a capsule',
  },
})
