// What ship and the isolated test and build say about a plan and each block
// they verify, and the isolated test and build themselves, which differ only
// in whether they run the kind's tests. Not a command module itself.

import {
  AshError,
  type PlannedBlock,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  runHarness,
  type ShipPlan,
  type Universe,
  universeRegistry,
  verifyShip,
  type Workspace,
} from '@ashlar/core'
import type { AshContext } from './context.ts'
import { expected, write } from './expected.ts'
import { reportLockfile } from './harness-output.ts'
import { writeTaskEvent } from './publish-output.ts'

// Notes on a plan before anything is verified. `mode` is 'ship' when ship
// will act on them, 'check' when the isolated test or build only reports.
export function describePlanned(
  plan: ShipPlan,
  mode: 'ship' | 'check',
): string[] {
  const lines: string[] = []
  for (const m of plan.caughtUp) {
    lines.push(
      mode === 'ship'
        ? `${m.key}: your change is already in ${m.onto}, so the workspace takes ${m.onto} as its base`
        : `${m.key}: your change is already in ${m.onto}, so ship would make no new version of it`,
    )
  }
  const cascaded = new Set(
    plan.items.filter((i) => i.cascade).map((i) => i.key),
  )
  for (const b of plan.behind) {
    // A cascaded block gets a more precise note below.
    if (cascaded.has(b.key)) continue
    lines.push(
      `${b.key}: unchanged since ${b.base}, and the universe has ${b.newest}; ash update brings it there`,
    )
  }
  for (const s of plan.stayPut) {
    lines.push(`${s.label} stays pinned to ${s.pins.join(', ')}`)
  }
  for (const item of plan.items) {
    if (item.cascade?.behind === undefined) continue
    lines.push(
      mode === 'ship'
        ? `${item.key} in this workspace stays on ${item.cascade.behind} while this ship makes ${item.version}; ash update brings it there`
        : `${item.key} in this workspace would stay on ${item.cascade.behind} while ship makes ${item.version}; ash update brings it there`,
    )
  }
  return lines
}

export function describeVerifyStart(item: PlannedBlock): string {
  const from = item.cascade
    ? `, a dependent, from ${item.base}`
    : item.base === undefined
      ? ''
      : item.merged
        ? `, your change from ${item.base} merged onto ${item.merged.onto}`
        : `, changed from ${item.base}`
  const pins = item.moved ? `, now pinning ${item.moved.join(', ')}` : ''
  const env = item.envFrom ? `, moving from ${item.envFrom}` : ''
  return `Verifying ${item.label} (${item.kind}, ${item.envId})${from}${pins}${env}`
}

// Spec B1, B3: `ash test` and `ash build`. Without --isolated, the fast run
// in the workspace harness (W3): each block's source checked or tested in
// place. With it, what ship would make, in isolation, writing nothing.
export function runVerify(
  ctx: AshContext,
  steps: 'build' | 'test',
  isolated: boolean,
  blocks: readonly string[],
): Promise<void | Error> {
  return isolated
    ? runIsolated(ctx, steps, blocks)
    : runFast(ctx, steps, blocks)
}

function runFast(
  ctx: AshContext,
  steps: 'build' | 'test',
  blocks: readonly string[],
): Promise<void | Error> {
  return expected(async () => {
    const universe = await resolveUniverse({
      cwd: ctx.cwd,
      configDir: ctx.configDir,
    })
    const workspace = await resolveWorkspace({ cwd: ctx.cwd, universe })
    const select = blocks.map((b) =>
      parseBlockRef(b, universe.config.scope, workspace.config.library),
    )
    const { plan, ran, failures } = await runHarness({
      workspace,
      universe,
      envs: ctx.envs,
      registry: universeRegistry(universe, ctx.exec),
      exec: ctx.exec,
      frozen: ctx.ci,
      select,
      steps,
      onEvent: (event) => {
        if (event.type === 'installed') {
          write(ctx, 'Installed the workspace harness in .ashlar/harness/')
          reportLockfile(ctx, event.lockChanged)
        } else if (event.type === 'dev-start') {
          const p = event.package
          write(
            ctx,
            `${steps === 'test' ? 'Testing' : 'Checking'} ${p.name} (${p.kind}, ${p.envId})`,
          )
        } else {
          writeTaskEvent(ctx, event)
        }
      },
    })
    for (const problem of plan.problems) write(ctx, `  problem: ${problem}`)
    if (ran.length === 0) {
      write(
        ctx,
        `Nothing to ${steps}: this workspace has no blocks yet. Start one with \`ash create\`.`,
      )
      return
    }
    const count = `${ran.length} block${ran.length === 1 ? '' : 's'}`
    if (failures.length > 0) {
      throw new AshError(
        `${failures.length} of ${count} failed:\n${failures.map((f) => `- ${f}`).join('\n')}`,
      )
    }
    write(
      ctx,
      steps === 'test'
        ? `Tested ${count} in place. ash test --isolated tests what ship would make.`
        : `Type-checked ${count} in place. ash build builds what ship would make, and the app.`,
    )
  })
}

function runIsolated(
  ctx: AshContext,
  steps: 'build' | 'test',
  blocks: readonly string[],
): Promise<void | Error> {
  return expected(async () => {
    const universe = await resolveUniverse({
      cwd: ctx.cwd,
      configDir: ctx.configDir,
    })
    const workspace = await resolveWorkspace({ cwd: ctx.cwd, universe })
    await verifyIsolated(ctx, steps, { workspace, universe, blocks })
  })
}

// What ship would make of the chosen blocks, every changed one with none
// named, verified in isolation and reported; it writes nothing.
export async function verifyIsolated(
  ctx: AshContext,
  steps: 'build' | 'test',
  opts: {
    readonly workspace: Workspace
    readonly universe: Universe
    readonly blocks: readonly string[]
  },
): Promise<void> {
  const { workspace, universe, blocks } = opts
  const select = blocks.map((b) =>
    parseBlockRef(b, universe.config.scope, workspace.config.library),
  )
  const plan = await verifyShip({
    workspace,
    universe,
    envs: ctx.envs,
    exec: ctx.exec,
    registry: universeRegistry(universe, ctx.exec),
    select,
    steps,
    onEvent: (event) => {
      if (event.type === 'planned') {
        for (const line of describePlanned(event.plan, 'check')) {
          write(ctx, line)
        }
      } else if (event.type === 'verify-start') {
        write(ctx, describeVerifyStart(event.item))
      } else {
        writeTaskEvent(ctx, event)
      }
    },
  })
  if (plan.items.length === 0) {
    write(
      ctx,
      plan.unchanged.length + plan.caughtUp.length > 0
        ? `Nothing to ${steps}: every block matches its base.`
        : `Nothing to ${steps}: this workspace has no blocks yet. Start one with \`ash create\`.`,
    )
    return
  }
  const done = steps === 'test' ? 'Built and tested' : 'Built'
  write(
    ctx,
    `${done} ${plan.items.map((i) => i.label).join(', ')} in isolation, as they would ship. Nothing was committed or published.`,
  )
  write(
    ctx,
    'That is against your local universe: ash ship pulls first, so it may merge further.',
  )
}
