import { AshError } from '@ashlar/core'
import { join, resolve } from 'node:path'
import type { AshContext } from './context.ts'
import { PromptCancelled, type Validate } from './prompt.ts'

// Runs a command body and turns an expected failure (an AshError from core, or
// a cancelled prompt) into a returned Error, which Stricli prints as a plain
// message with exit 1. Anything else is a bug and keeps its stack.
export async function expected(
  body: () => Promise<void>,
): Promise<void | Error> {
  try {
    await body()
  } catch (error) {
    if (error instanceof AshError || error instanceof PromptCancelled)
      return error
    throw error
  }
}

// Every prompt has a flag (CLAUDE.md). Returns the flag's value, asks when it
// is missing and the terminal is interactive, and otherwise fails naming the
// flag, so CI and pipes never hang. `validate` checks a flag's value the same
// way it checks a typed answer; a bad answer is asked again instead of ending
// the command. `fallback` is offered as the default answer.
export async function flagOrAsk(
  ctx: AshContext,
  flag: string,
  value: string | undefined,
  question: string,
  opts: { readonly fallback?: string; readonly validate?: Validate } = {},
): Promise<string> {
  if (value !== undefined) {
    const answer = value.trim()
    const problem = await opts.validate?.(answer)
    if (problem) throw new AshError(`--${flag}: ${problem}`)
    return answer
  }
  if (!ctx.interactive) {
    throw new AshError(`--${flag} is required when not running interactively`)
  }
  const answer = await ctx.prompt.text(question, {
    default: opts.fallback,
    validate: opts.validate,
  })
  return answer.trim()
}

// Turns a check that throws AshError, or rejects with one, into a prompt
// check.
export function check(fn: (answer: string) => unknown): Validate {
  return async (answer) => {
    try {
      await fn(answer)
      return undefined
    } catch (error) {
      if (error instanceof AshError) return error.message
      throw error
    }
  }
}

// A path from a flag or an answer, relative to the cwd. Expands a leading ~,
// since prompt answers (and `--dir=~/x` in some shells) never reach a shell
// that would.
export function resolvePath(ctx: AshContext, path: string): string {
  const trimmed = path.trim()
  const expanded =
    trimmed === '~'
      ? ctx.home
      : trimmed.startsWith('~/')
        ? join(ctx.home, trimmed.slice(2))
        : trimmed
  return resolve(ctx.cwd, expanded)
}

export function write(ctx: AshContext, text: string): void {
  ctx.process.stdout.write(`${text}\n`)
}
