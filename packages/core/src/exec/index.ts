// Running other programs (git, npm, pnpm, tsc). Core and envs take an Exec
// instead of calling child_process, so tests can script what a process says.

import { execFile } from 'node:child_process'
import { AshError } from '../errors.ts'

export interface ExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type Exec = (
  command: string,
  args: readonly string[],
  opts: { readonly cwd: string },
) => Promise<ExecResult>

// Runs a process without a shell. A non-zero exit is a result, not an
// exception; a command that cannot start at all is an AshError.
export const realExec: Exec = (command, args, { cwd }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error?.code === 'ENOENT') {
          reject(
            new AshError(
              `could not run ${command}: not found on PATH, or ${cwd} does not exist`,
            ),
          )
          return
        }
        const code = error
          ? typeof error.code === 'number'
            ? error.code
            : 1
          : 0
        resolve({ code, stdout, stderr })
      },
    )
  })

// Runs a process and turns a non-zero exit into an AshError carrying the end
// of its output, which is where tools put the reason.
export async function run(
  exec: Exec,
  command: string,
  args: readonly string[],
  opts: { readonly cwd: string },
): Promise<ExecResult> {
  const result = await exec(command, args, opts)
  if (result.code !== 0) {
    const output = tail(result.stderr.trim() || result.stdout.trim())
    throw new AshError(
      `${command} ${args.join(' ')} failed (exit ${result.code})${output ? `\n${output}` : ''}`,
    )
  }
  return result
}

function tail(text: string, lines = 20): string {
  return text.split('\n').slice(-lines).join('\n')
}
