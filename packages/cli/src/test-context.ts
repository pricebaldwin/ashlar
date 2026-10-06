import { type Env, type Exec, realExec } from '@ashlar/core'
import { envDefault } from '@ashlar/env-default'
import { run } from '@stricli/core'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from './app.ts'
import type { Attach } from './attach.ts'
import type { Prompter } from './prompt.ts'

// Test helper, not a test: runs the CLI in-process with captured output,
// scripted prompt answers, and optionally scripted processes. Lives outside
// __tests__ so vitest does not collect it.

export interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  // Every answer a prompt turned down and every warning a prompt showed, in
  // order.
  readonly rejected: readonly string[]
}

// Answers prompts in order. An answer a prompt's check turns down is recorded
// in `rejected`, and the question takes the next answer, as a person would
// retype it. Fails the run if a command asks more questions than the test
// scripted.
export function scriptedPrompter(
  answers: readonly (string | boolean)[],
  rejected: string[] = [],
): Prompter {
  const queue = [...answers]
  const next = (message: string) => {
    if (queue.length === 0) throw new Error(`unexpected prompt: ${message}`)
    return queue.shift()!
  }
  return {
    async text(message, opts) {
      for (;;) {
        const answer = String(next(message)).trim() || opts?.default || ''
        const problem = await opts?.validate?.(answer)
        if (!problem) return answer
        rejected.push(problem)
      }
    },
    async select(message) {
      return String(next(message)) as never
    },
    async confirm(message) {
      return Boolean(next(message))
    },
    warn(message) {
      rejected.push(message)
    },
  }
}

export async function runAsh(
  argv: readonly string[],
  opts: {
    answers?: readonly (string | boolean)[]
    interactive?: boolean
    ci?: boolean
    cwd?: string
    home?: string
    configDir?: string
    exec?: Exec
    attach?: Attach
    envs?: readonly Env[]
  } = {},
): Promise<RunResult> {
  let stdout = ''
  let stderr = ''
  const rejected: string[] = []
  const proc = {
    stdout: { write: (s: string) => void (stdout += s) },
    stderr: { write: (s: string) => void (stderr += s) },
    env: {},
    exitCode: undefined as number | string | null | undefined,
  }
  await run(app, argv, {
    process: proc,
    prompt: scriptedPrompter(opts.answers ?? [], rejected),
    interactive: opts.interactive ?? false,
    ci: opts.ci ?? false,
    cwd: opts.cwd ?? process.cwd(),
    // Never the real home or user config: a path nothing else uses, unless
    // the test passes its own to share between runs.
    home: opts.home ?? join(tmpdir(), `ashlar-home-${randomUUID()}`),
    configDir:
      opts.configDir ?? join(tmpdir(), `ashlar-config-${randomUUID()}`),
    exec: opts.exec ?? realExec,
    // Never a real long-running program by accident.
    attach:
      opts.attach ??
      (async (command) => {
        throw new Error(`unexpected attach: ${command}`)
      }),
    envs: opts.envs ?? [envDefault],
  })
  return { stdout, stderr, exitCode: Number(proc.exitCode ?? 0), rejected }
}
