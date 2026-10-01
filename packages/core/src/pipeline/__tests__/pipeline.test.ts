import { describe, expect, it } from 'vitest'
import type { Exec } from '../../exec/index.ts'
import type { BlockVersion } from '../../library/index.ts'
import { type PipelineEvent, runPipeline, type Task } from '../index.ts'

const block: BlockVersion = {
  library: { name: 'ui', dir: '/u/ui', config: {} },
  block: 'button',
  version: '1.0.0',
  dir: '/u/ui/button/1.0.0',
  manifest: {
    name: '@acme/ui.button',
    version: '1.0.0',
    ashlar: { kind: 'node' },
  },
}

const exec: Exec = async () => ({ code: 0, stdout: '', stderr: '' })
const ctx = { block, envId: 'e@1.0.0', workDir: '/work', registries: {}, exec }

function task(name: string, ran: string[], fail?: string): Task {
  return {
    name,
    async run(c) {
      ran.push(name)
      c.log(`${name} in ${c.workDir}`)
      if (fail) throw new Error(fail)
    },
  }
}

describe('runPipeline', () => {
  it('runs tasks in order and reports each one', async () => {
    const ran: string[] = []
    const events: PipelineEvent[] = []
    await runPipeline([task('install', ran), task('compile', ran)], ctx, (e) =>
      events.push(e),
    )
    expect(ran).toEqual(['install', 'compile'])
    expect(events.map((e) => `${e.type}:${e.task}`)).toEqual([
      'task-start:install',
      'task-log:install',
      'task-done:install',
      'task-start:compile',
      'task-log:compile',
      'task-done:compile',
    ])
    expect(events[1]).toMatchObject({
      block: '@acme/ui.button@1.0.0',
      line: 'install in /work',
    })
  })

  it('stops at the first failure and names the block and the task', async () => {
    const ran: string[] = []
    const run = runPipeline(
      [
        task('install', ran),
        task('compile', ran, 'tsc exploded'),
        task('push', ran),
      ],
      ctx,
      () => {},
    )
    await expect(run).rejects.toThrow(
      '@acme/ui.button@1.0.0: compile failed: tsc exploded',
    )
    expect(ran).toEqual(['install', 'compile'])
  })
})
