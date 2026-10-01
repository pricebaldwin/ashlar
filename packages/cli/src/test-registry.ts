// A Verdaccio running in this process, so tests push for real with npm and
// install with pnpm without touching anyone's actual registry. Not a test
// itself; it sits beside test-context.ts.

import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { realExec } from '@ashlar/core'
import { tempDir } from '@ashlar/core/testing'
import { runServer } from 'verdaccio'

// The scope test universes publish under.
export const TEST_SCOPE = '@ashtest'

export interface TestRegistry {
  readonly url: string
  readonly port: number
  // What `npm view <name> --json` says about a package.
  view(name: string, url?: string): Promise<Record<string, unknown>>
  close(): void
}

// Starts the registry with one user, and points this process's npm config
// at a file holding that user's token. npm keys credentials by registry URL,
// exactly as it would for a real registry in ~/.npmrc. The scope line points
// somewhere else on purpose: a user-level scope registry beats --registry,
// and ash must still reach the universe's registry.
export async function startRegistry(): Promise<TestRegistry> {
  const dir = await tempDir('ashlar-verdaccio-')
  const app = await runServer({
    self_path: dir,
    storage: join(dir, 'storage'),
    auth: { htpasswd: { file: join(dir, 'htpasswd'), max_users: 10 } },
    uplinks: {},
    packages: { '**': { access: '$all', publish: '$authenticated' } },
    log: { type: 'stdout', format: 'pretty', level: 'fatal' },
  } as never)
  const server = app.listen(0)
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}/`

  const response = await fetch(`${url}-/user/org.couchdb.user:ashlar`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ashlar', password: 'ashlar-test-password' }),
  })
  const { token } = (await response.json()) as { token: string }
  const npmrc = join(dir, 'npmrc')
  await writeFile(
    npmrc,
    `//127.0.0.1:${port}/:_authToken=${token}\n${TEST_SCOPE}:registry=http://wrong.invalid/\n`,
  )
  process.env.npm_config_userconfig = npmrc

  return {
    url,
    port,
    async view(name, at = url) {
      const result = await realExec(
        'npm',
        [
          'view',
          name,
          '--json',
          '--registry',
          at,
          `--${TEST_SCOPE}:registry=${at}`,
        ],
        { cwd: await tempDir() },
      )
      return JSON.parse(result.stdout)
    },
    close: () => server.close(),
  }
}
