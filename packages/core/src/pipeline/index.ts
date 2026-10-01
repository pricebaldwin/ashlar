// Tasks and pipelines. A task is one lifecycle step run on one block version
// in an isolated directory. It never decides which blocks run or in what
// order; the routines (publish, later ship) do. Spec K2, T1.

import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { type BlockVersion, versionLabel } from '../library/index.ts'

export interface TaskContext {
  readonly block: BlockVersion
  // The env this block version is processed with (spec E3).
  readonly envId: string
  // An isolated copy of the version directory. Tasks read and write only here.
  readonly workDir: string
  // npm scope to registry URL, from the universe.
  readonly registries: Readonly<Record<string, string>>
  readonly exec: Exec
  readonly log: (line: string) => void
}

export interface Task {
  readonly name: string
  run(ctx: TaskContext): Promise<void>
}

export type PipelineEvent =
  | {
      readonly type: 'task-start'
      readonly block: string
      readonly task: string
    }
  | {
      readonly type: 'task-done'
      readonly block: string
      readonly task: string
    }
  | {
      readonly type: 'task-log'
      readonly block: string
      readonly task: string
      readonly line: string
    }

// Runs tasks in order and stops at the first failure, which comes back as an
// AshError naming the block and the task.
export async function runPipeline(
  tasks: readonly Task[],
  ctx: Omit<TaskContext, 'log'>,
  onEvent: (event: PipelineEvent) => void,
): Promise<void> {
  const block = versionLabel(ctx.block)
  for (const task of tasks) {
    onEvent({ type: 'task-start', block, task: task.name })
    const log = (line: string) =>
      onEvent({ type: 'task-log', block, task: task.name, line })
    try {
      await task.run({ ...ctx, log })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new AshError(`${block}: ${task.name} failed: ${reason}`, {
        cause: error,
      })
    }
    onEvent({ type: 'task-done', block, task: task.name })
  }
}
