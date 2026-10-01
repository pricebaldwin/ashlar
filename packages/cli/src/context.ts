import type { Env, Exec } from '@ashlar/core'
import type { CommandContext } from '@stricli/core'
import type { Prompter } from './prompt.ts'

// What every command receives as `this`. Commands reach the terminal, the
// working directory, and other processes only through this object, so tests
// can swap in captured streams, scripted answers, and scripted processes
// without touching the real ones.
export interface AshContext extends CommandContext {
  readonly prompt: Prompter
  // False when stdin or stdout is not a TTY (CI, pipes). A command that would
  // prompt must fail and name the missing flag instead, so nothing hangs.
  readonly interactive: boolean
  readonly cwd: string
  // The user's home directory, for defaults like where a new universe goes.
  readonly home: string
  // Where the user config lives (~/.config/ashlar), which records this
  // machine's universe.
  readonly configDir: string
  readonly exec: Exec
  // The envs this ash can build with. Core never imports one itself. The
  // first is the default env for a new universe.
  readonly envs: readonly Env[]
}
