import {
  AshError,
  installDependency,
  packageName,
  parseBlockRef,
  refreshHarness,
  resolveUniverse,
  resolveWorkspace,
  universeRegistry,
  type Workspace,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'
import { reportAppLinks, reportLockfile } from '../harness-output.ts'

interface InstallFlags {
  readonly dev?: boolean
}

// Spec D1, D3, K9. Adds a dependency to one workspace block, then brings
// the harness up to date so the block can use it right away.
export const installCommand = buildCommand({
  func(
    this: AshContext,
    flags: InstallFlags,
    npmModule: string,
    blockArg: string,
  ) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const ref = parseBlockRef(
        blockArg,
        universe.config.scope,
        workspace.config.library,
      )
      if (ref.type === 'library') {
        throw new AshError(
          `"${blockArg}" is a library. Name one of its blocks, as ${ref.library}.<block>.`,
        )
      }
      if (ref.version) {
        throw new AshError(
          `"${blockArg}": install changes the block in this workspace, so leave off @${ref.version}`,
        )
      }
      const registry = universeRegistry(universe, this.exec)
      const installed = await installDependency({
        workspace,
        universe,
        envs: this.envs,
        exec: this.exec,
        registry,
        block: ref,
        spec: dependencySpec(npmModule, universe.config.scope, workspace),
        dev: flags.dev ?? false,
      })
      const key = `${ref.library}.${ref.block}`
      write(
        this,
        `Added ${installed.name} ${installed.range} to ${key}'s ${installed.field}${
          installed.previous === undefined
            ? ''
            : `, where it was ${installed.previous}`
        }`,
      )
      if (installed.note) write(this, `  ${installed.note}`)
      const {
        installed: harness,
        lockChanged,
        plan,
        app,
      } = await refreshHarness({
        workspace,
        universe,
        envs: this.envs,
        registry,
        exec: this.exec,
        frozen: this.ci,
      })
      if (harness) write(this, 'Installed it in the workspace harness.')
      for (const problem of [...plan.kindProblems, ...plan.problems]) {
        write(this, `  problem: ${problem}`)
      }
      reportLockfile(this, lockChanged)
      reportAppLinks(this, app)
    })
  },
  parameters: {
    flags: {
      dev: {
        kind: 'boolean',
        brief:
          "Add it to devDependencies: only the block's own build and tests use it",
        optional: true,
        withNegated: false,
      },
    },
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'npm-module',
          brief:
            'npm package, as name or name@range; or a block of this universe, by its package name or as .block',
          parse: String,
        },
        {
          placeholder: 'block',
          brief: 'Block that depends on it, as library.block',
          parse: String,
        },
      ],
    },
  },
  docs: { brief: 'Add a dependency to one block' },
})

// A block of the default library, as .block (U8), installs by its package
// name. No npm package name starts with a dot, so nothing else is taken.
function dependencySpec(
  text: string,
  scope: string,
  workspace: Workspace,
): string {
  if (!text.trim().startsWith('.')) return text
  const ref = parseBlockRef(text, scope, workspace.config.library)
  if (ref.type === 'library') return text
  const name = packageName(scope, ref.library, ref.block)
  return ref.version ? `${name}@${ref.version}` : name
}
