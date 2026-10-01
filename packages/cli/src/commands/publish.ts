import {
  resolveUniverse,
  planPublish,
  runPublish,
  universeRegistry,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'
import {
  countVersions,
  describeVersion,
  writeTaskEvent,
} from '../publish-output.ts'

interface PublishFlags {
  readonly dryRun?: boolean
}

// Spec P1-P6, section 6 (Publish).
export const publishCommand = buildCommand({
  func(this: AshContext, flags: PublishFlags, library?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const registry = universeRegistry(universe, this.exec)
      const plan = await planPublish({
        universe,
        registry,
        envs: this.envs,
        library,
      })
      if (plan.items.length === 0) {
        write(this, `Nothing to publish: ${registry.url} has every version.`)
        return
      }
      if (flags.dryRun) {
        write(
          this,
          `Would publish ${countVersions(plan.items.length)} to ${registry.url}:`,
        )
        for (const item of plan.items) write(this, `  ${describeVersion(item)}`)
        return
      }

      await runPublish(plan, {
        universe,
        envs: this.envs,
        exec: this.exec,
        onEvent: (event) => writeTaskEvent(this, event),
      })
      write(
        this,
        `Published ${countVersions(plan.items.length)} to ${registry.url}.`,
      )
    })
  },
  parameters: {
    flags: {
      dryRun: {
        kind: 'boolean',
        brief: 'List what would be published without building anything',
        optional: true,
        withNegated: false,
      },
    },
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'library',
          brief: 'Library to publish, all by default',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: { brief: 'Push universe versions the registry does not have yet' },
})
