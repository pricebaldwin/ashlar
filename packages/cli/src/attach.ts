// Running a program the user watches, like a dev server: its output goes
// straight to the terminal, and it runs until it ends or the user stops it.
// Everything else runs through Exec, which waits and captures output. The
// CLI's alone: core only says what to run. Not a command module itself.

import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { AshError } from '@ashlar/core'

export interface AttachResult {
  // The program's exit code, or 128 plus the signal that ended it.
  readonly code: number
  // True when ash was told to stop (Ctrl-C, or a signal) while it ran.
  readonly stopped: boolean
}

export type Attach = (
  command: string,
  args: readonly string[],
  opts: { readonly cwd: string },
) => Promise<AttachResult>

// In a terminal, Ctrl-C reaches the whole process group, the program
// included, so ash only has to stay alive until the program is done.
// Without one, and for every other signal, ash passes it on.
export const realAttach: Attach = (command, args, { cwd }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    let stopped = false
    const forward = (signal: NodeJS.Signals) => () => {
      stopped = true
      child.kill(signal)
    }
    const handlers: [NodeJS.Signals, () => void][] = [
      [
        'SIGINT',
        process.stdin.isTTY
          ? () => {
              stopped = true
            }
          : forward('SIGINT'),
      ],
      ['SIGTERM', forward('SIGTERM')],
      ['SIGHUP', forward('SIGHUP')],
    ]
    for (const [signal, handler] of handlers) process.on(signal, handler)
    const done = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
    }
    child.on('error', (error: NodeJS.ErrnoException) => {
      done()
      reject(
        error.code === 'ENOENT'
          ? new AshError(
              `could not run ${command}: not found, or ${cwd} does not exist`,
            )
          : error,
      )
    })
    child.on('exit', (code, signal) => {
      done()
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        stopped,
      })
    })
  })
