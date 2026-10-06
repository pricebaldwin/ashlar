import {
  AshError,
  prepareStories,
  resolveUniverse,
  resolveWorkspace,
  universeRegistry,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, resolvePath, write } from '../expected.ts'
import { reportLockfile } from '../harness-output.ts'

interface StoriesFlags {
  readonly port?: number
  readonly build?: string
}

// Spec U5, W3. Shows the workspace's stories in its env's preview
// (Storybook, for env-default): a dev server in the foreground until the
// user stops it, or with --build a static site. Brings the harness up to
// date first, never the app's entries.
export const storiesCommand = buildCommand({
  func(this: AshContext, flags: StoriesFlags) {
    return expected(async () => {
      if (flags.port !== undefined && flags.build !== undefined) {
        throw new AshError(
          '--port is for the dev server, and --build writes a static site instead; pass one of them',
        )
      }
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const outDir =
        flags.build === undefined ? undefined : resolvePath(this, flags.build)
      const { plan, installed, lockChanged, run } = await prepareStories({
        workspace,
        universe,
        envs: this.envs,
        registry: universeRegistry(universe, this.exec),
        exec: this.exec,
        frozen: this.ci,
        mode:
          outDir === undefined
            ? {
                type: 'serve',
                ...(flags.port !== undefined && { port: flags.port }),
                interactive: this.interactive,
              }
            : { type: 'build', outDir },
      })
      if (installed) write(this, 'Installed the workspace harness.')
      reportLockfile(this, lockChanged)
      for (const problem of [...plan.kindProblems, ...plan.problems]) {
        write(this, `  problem: ${problem}`)
      }
      const { preview } = plan
      for (const { key, add } of preview?.without ?? []) {
        write(this, `No stories yet: ${key}; add ${add}`)
      }
      if (!preview || !run) {
        throw new AshError(
          preview
            ? 'No block in this workspace has a story yet, so there is nothing to show.'
            : 'No block in this workspace is of a kind that keeps stories, so there is nothing to show.',
        )
      }
      write(this, `${run.name}: ${preview.blocks.join(', ')}`)
      const { code, stopped } = await this.attach(run.command, run.args, {
        cwd: run.cwd,
      })
      if (outDir === undefined) {
        // Stopping the dev server is how it ends.
        if (code !== 0 && !stopped) {
          throw new AshError(`${run.name} stopped with exit code ${code}`)
        }
        return
      }
      if (code !== 0) {
        throw new AshError(
          `${run.name} could not build${stopped ? ': stopped' : ` (exit code ${code})`}`,
        )
      }
      write(this, `Wrote a static ${run.name} to ${outDir}`)
    })
  },
  parameters: {
    flags: {
      port: {
        kind: 'parsed',
        parse: parsePort,
        placeholder: 'port',
        brief: "Port for the dev server, instead of the tool's default",
        optional: true,
      },
      build: {
        kind: 'parsed',
        parse: String,
        placeholder: 'dir',
        brief:
          'Write a static site to this directory instead of serving; it must be new, empty, or an earlier build',
        optional: true,
      },
    },
  },
  docs: { brief: "See the workspace's stories" },
})

function parsePort(text: string): number {
  const port = Number(text)
  if (!/^\d+$/.test(text.trim()) || port < 1 || port > 65535) {
    throw new Error(`"${text}" is not a port: give a number from 1 to 65535`)
  }
  return port
}
