import * as clack from '@clack/prompts'

// Checks an answer: undefined accepts it, a string says what is wrong, and
// the same question is asked again.
export type Validate = (
  answer: string,
) => string | undefined | Promise<string | undefined>

export interface TextOptions {
  // Offered as the answer when the user just presses Enter.
  readonly default?: string
  readonly validate?: Validate
}

// The questions a command can ask. Every question should also be answerable
// by a flag, so a prompt only runs when that flag is missing.
export interface Prompter {
  text(message: string, opts?: TextOptions): Promise<string>
  // `hints` says a word more about an option, shown beside it.
  select<T extends string>(
    message: string,
    options: readonly T[],
    hints?: Readonly<Partial<Record<T, string>>>,
  ): Promise<T>
  confirm(message: string): Promise<boolean>
  // Something went wrong, but the command carries on and asks again.
  warn(message: string): void
}

// Thrown when the user cancels a prompt (Ctrl+C or Esc).
export class PromptCancelled extends Error {
  constructor() {
    super('cancelled')
  }
}

function answered<T>(value: T | symbol): T {
  if (clack.isCancel(value)) throw new PromptCancelled()
  return value as T
}

export const clackPrompter: Prompter = {
  async text(message, opts) {
    const validate = opts?.validate
    return answered<string>(
      await clack.text({
        message,
        placeholder: opts?.default,
        defaultValue: opts?.default,
        // clack validates what was typed, before it fills in the default, so
        // check the answer the user will actually get.
        validate:
          validate &&
          ((typed) => validate(typed?.trim() || opts?.default || '')),
      }),
    )
  },
  async select(message, options, hints) {
    // Selected as plain strings: clack's Option type does not resolve for an
    // unconstrained generic.
    const choice = answered<string>(
      await clack.select<string>({
        message,
        options: options.map((value) => ({ value, hint: hints?.[value] })),
      }),
    )
    return choice as (typeof options)[number]
  },
  async confirm(message) {
    return answered<boolean>(await clack.confirm({ message }))
  },
  warn(message) {
    clack.log.warn(message)
  },
}
