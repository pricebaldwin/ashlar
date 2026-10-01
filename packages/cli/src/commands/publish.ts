import {
  resolveUniverse,
  planPublish,
  type PlannedVersion,
  type PublishEvent,
  runPublish,
  universeRegistry,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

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
      const count = (n: number) => `${n} version${n === 1 ? '' : 's'}`

      if (plan.items.length === 0) {
        write(this, `Nothing to publish: ${registry.url} has every version.`)
        return
      }
      if (flags.dryRun) {
        write(
          this,
          `Would publish ${count(plan.items.length)} to ${registry.url}:`,
        )
        for (const item of plan.items) write(this, `  ${describe(item)}`)
        return
      }

      await runPublish(plan, {
        universe,
        envs: this.envs,
        exec: this.exec,
        onEvent: (event: PublishEvent) => {
          if (event.type === 'version-start') write(this, describe(event.item))
          else if (event.type === 'task-start') write(this, `  ${event.task}`)
          else if (event.type === 'task-log') write(this, `    ${event.line}`)
        },
      })
      write(this, `Published ${count(plan.items.length)} to ${registry.url}.`)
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

function describe(item: PlannedVersion): string {
  const tag = item.tag === 'latest' ? '' : `, tag ${item.tag}`
  return `${item.label} (${item.kind}, ${item.envId}${tag})`
}
