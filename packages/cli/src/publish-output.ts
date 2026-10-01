import type { PipelineEvent, PlannedVersion, PublishEvent } from '@ashlar/core'
import type { AshContext } from './context.ts'
import { write } from './expected.ts'

// How publish, and ship when it publishes, report each version and task.
export function describeVersion(item: PlannedVersion): string {
  const tag = item.tag === 'latest' ? '' : `, tag ${item.tag}`
  return `${item.label} (${item.kind}, ${item.envId}${tag})`
}

export function writeTaskEvent(
  ctx: AshContext,
  event: PipelineEvent | PublishEvent,
): void {
  if (event.type === 'version-start') write(ctx, describeVersion(event.item))
  else if (event.type === 'task-start') write(ctx, `  ${event.task}`)
  else if (event.type === 'task-log') write(ctx, `    ${event.line}`)
}

export function countVersions(n: number): string {
  return `${n} version${n === 1 ? '' : 's'}`
}
