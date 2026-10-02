import {
  AshError,
  type Bump,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  ship,
  type ShipEvent,
  universeRegistry,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'
import { notImplemented } from '../not-implemented.ts'
import { countVersions, writeTaskEvent } from '../publish-output.ts'
import { describeSync } from '../sync-output.ts'

interface ShipFlags {
  readonly major?: boolean
  readonly minor?: boolean
  readonly patch?: boolean
  readonly scratch?: boolean
}

function flag(brief: string) {
  return { kind: 'boolean', brief, optional: true, withNegated: false } as const
}

// Spec S1-S7, V8, X1, section 6 (Ship). Ships new blocks and changes made on
// a block's newest version so far; a change that needs a merge or a cascade
// stops with "not implemented yet", and so does --scratch.
export const shipCommand = buildCommand({
  func(this: AshContext, flags: ShipFlags, ...blocks: string[]) {
    if (flags.scratch) return notImplemented('ship --scratch')
    return expected(async () => {
      const bumps = (['major', 'minor', 'patch'] as const).filter(
        (b) => flags[b],
      )
      if (bumps.length > 1) {
        throw new AshError('pass only one of --major, --minor, --patch')
      }
      const bump: Bump = bumps[0] ?? 'patch'
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const select = blocks.map((b) => parseBlockRef(b, universe.config.scope))

      const verified: string[] = []
      const result = await ship({
        workspace,
        universe,
        envs: this.envs,
        exec: this.exec,
        bump,
        select,
        registryFor: (u) => universeRegistry(u, this.exec),
        onEvent: (event) => report(this, event, verified),
      })

      if (!result.commit) {
        write(
          this,
          result.plan.unchanged.length > 0
            ? 'Nothing to ship: every block matches its base.'
            : 'Nothing to ship: this workspace has no blocks yet. Start one with `ash create`.',
        )
      } else if (result.published === undefined) {
        write(this, 'Publish mode is manual: run `ash publish` when ready.')
      } else if (result.published > 0) {
        write(this, `Published ${countVersions(result.published)}.`)
      }
    })
  },
  parameters: {
    flags: {
      major: flag('Bump the major version'),
      minor: flag('Bump the minor version'),
      patch: flag('Bump the patch version (default)'),
      scratch: flag('Ship to the universe scratch area, unverified'),
    },
    positional: {
      kind: 'array',
      parameter: {
        placeholder: 'block',
        brief:
          'Blocks (library.block) or libraries to ship, every changed block by default',
        parse: String,
      },
    },
  },
  docs: {
    brief:
      'Verify changed blocks, assign versions, and commit them to the universe',
  },
})

function report(ctx: AshContext, event: ShipEvent, verified: string[]): void {
  switch (event.type) {
    case 'pulled':
    case 'unpushed':
    case 'pushed':
      write(ctx, describeSync(event))
      return
    case 'verify-start':
      verified.push(event.item.label)
      write(
        ctx,
        `Verifying ${event.item.label} (${event.item.kind}, ${event.item.envId})${
          event.item.base === undefined
            ? ''
            : `, changed from ${event.item.base}`
        }`,
      )
      return
    case 'committed':
      write(
        ctx,
        `Shipped ${verified.join(', ')} as ${event.commit.slice(0, 7)}`,
      )
      return
    case 'publish-planned': {
      const { items, registry } = event.plan
      write(
        ctx,
        items.length === 0
          ? `Nothing to publish: ${registry.url} has every version.`
          : `Publishing ${countVersions(items.length)} to ${registry.url}:`,
      )
      return
    }
    default:
      writeTaskEvent(ctx, event)
  }
}
