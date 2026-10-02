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

// Spec S1-S7, V8, X1, section 6 (Ship). --scratch stops with "not
// implemented yet".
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
          result.plan.unchanged.length + result.plan.caughtUp.length > 0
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
    case 'planned':
      for (const m of event.plan.caughtUp) {
        write(
          ctx,
          `${m.key}: your change is already in ${m.onto}, so the workspace takes ${m.onto} as its base`,
        )
      }
      const cascaded = new Set(
        event.plan.items.filter((i) => i.cascade).map((i) => i.key),
      )
      for (const b of event.plan.behind) {
        // A cascaded block gets a more precise note below.
        if (cascaded.has(b.key)) continue
        write(
          ctx,
          `${b.key}: unchanged since ${b.base}, and the universe has ${b.newest}; ash update brings it there`,
        )
      }
      for (const s of event.plan.stayPut) {
        write(ctx, `${s.label} stays pinned to ${s.pins.join(', ')}`)
      }
      for (const item of event.plan.items) {
        if (item.cascade?.behind === undefined) continue
        write(
          ctx,
          `${item.key} in this workspace stays on ${item.cascade.behind} while this ship makes ${item.version}; ash update brings it there`,
        )
      }
      return
    case 'verify-start': {
      const { item } = event
      verified.push(item.label)
      const from = item.cascade
        ? `, a dependent, from ${item.base}`
        : item.base === undefined
          ? ''
          : item.merged
            ? `, your change from ${item.base} merged onto ${item.merged.onto}`
            : `, changed from ${item.base}`
      const pins = item.moved ? `, now pinning ${item.moved.join(', ')}` : ''
      const env = item.envFrom ? `, moving from ${item.envFrom}` : ''
      write(
        ctx,
        `Verifying ${item.label} (${item.kind}, ${item.envId})${from}${pins}${env}`,
      )
      return
    }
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
