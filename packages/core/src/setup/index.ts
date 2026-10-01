// The checks `ash setup` runs and reports: the tools Ashlar shells out to,
// and whether npm is logged in to the universe's registry. Checks only
// report; setup never installs tools or stores credentials. Spec V5, V7.

import { tmpdir } from 'node:os'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'

export interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export const MIN_NODE_MAJOR = 24

// git creates and commits the universe; node, npm, and pnpm build and publish
// blocks.
export async function checkToolchain(
  exec: Exec,
  cwd: string,
): Promise<Check[]> {
  const checks: Check[] = []
  for (const tool of ['git', 'node', 'npm', 'pnpm']) {
    let version: string
    try {
      const result = await exec(tool, ['--version'], { cwd })
      if (result.code !== 0) throw new AshError(result.stderr.trim())
      version = (/\d+\.\d+\.\d+/.exec(result.stdout) ?? [
        result.stdout.trim(),
      ])[0]
    } catch (error) {
      if (!(error instanceof AshError)) throw error
      checks.push({ name: tool, ok: false, detail: 'not found on PATH' })
      continue
    }
    const major = Number(version.split('.')[0])
    if (tool === 'node' && major < MIN_NODE_MAJOR) {
      checks.push({
        name: tool,
        ok: false,
        detail: `${version}, but Ashlar needs ${MIN_NODE_MAJOR} or newer`,
      })
    } else {
      checks.push({ name: tool, ok: true, detail: version })
    }
  }
  return checks
}

// Asks the registry who npm is logged in as, with whatever credentials the
// user's npm config has for that URL.
export async function checkRegistryLogin(
  exec: Exec,
  url: string,
): Promise<Check> {
  const result = await exec('npm', ['whoami', '--registry', url], {
    cwd: tmpdir(),
  })
  if (result.code === 0) {
    return {
      name: url,
      ok: true,
      detail: `logged in as ${result.stdout.trim()}`,
    }
  }
  const output = result.stderr + result.stdout
  if (/E401|ENEEDAUTH/.test(output)) {
    return {
      name: url,
      ok: false,
      detail: `not logged in. Publishing will fail until you run: npm login --registry ${url}`,
    }
  }
  const reason = output.trim().split('\n').at(-1) ?? 'no output'
  return {
    name: url,
    ok: false,
    detail: `could not check the login: ${reason}`,
  }
}
