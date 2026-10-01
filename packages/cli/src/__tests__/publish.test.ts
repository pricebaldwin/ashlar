import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type Exec, realExec } from '@ashlar/core'
import { makeUniverse, tempDir, writeVersion } from '@ashlar/core/testing'
import { ENV_DEFAULT_ID } from '@ashlar/env-default'
import { runServer } from 'verdaccio'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

const HELLO = {
  'src/index.ts':
    "import { greeting } from './greeting.ts'\nexport const hello = (name: string): string => `${greeting}, ${name}`\n",
  'src/greeting.ts': "export const greeting = 'Hello'\n",
}

// Answers `npm view` as if the registry has nothing yet; fails anything else.
const emptyRegistry: Exec = async (command, args) => {
  if (command === 'npm' && args[0] === 'view') {
    return { code: 1, stdout: '{"error":{"code":"E404"}}', stderr: '' }
  }
  throw new Error(`unexpected ${command} ${args.join(' ')}`)
}

describe('ash publish --dry-run', () => {
  it('lists what would go and builds nothing', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      env: ENV_DEFAULT_ID,
      libraries: ['ui', 'data'],
    })
    await writeVersion(universe, 'ui', 'button', '1.0.0', { files: HELLO })
    await writeVersion(universe, 'data', 'slice', '0.1.0', { files: HELLO })
    const result = await runAsh(['publish', '--dry-run'], {
      cwd: universe.root,
      exec: emptyRegistry,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        'Would publish 2 versions to http://registry.invalid/:',
        `  @acme/data.slice@0.1.0 (node, ${ENV_DEFAULT_ID})`,
        `  @acme/ui.button@1.0.0 (node, ${ENV_DEFAULT_ID})`,
        '',
      ].join('\n'),
    )
  })

  it('limits itself to the named library', async () => {
    const universe = await makeUniverse({
      env: ENV_DEFAULT_ID,
      libraries: ['ui', 'data'],
    })
    await writeVersion(universe, 'ui', 'button', '1.0.0', { files: HELLO })
    await writeVersion(universe, 'data', 'slice', '0.1.0', { files: HELLO })
    const result = await runAsh(['publish', 'ui', '--dry-run'], {
      cwd: universe.root,
      exec: emptyRegistry,
    })
    expect(result.stdout).toContain('Would publish 1 version')
    expect(result.stdout).not.toContain('data.slice')
  })

  it('fails outside a universe', async () => {
    const result = await runAsh(['publish'], { cwd: await tempDir() })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      'no universe is set up on this machine. Run `ash setup`',
    )
  })
})

// The real thing: npm and pnpm against a Verdaccio running in this process, so
// the push path is tested without touching anyone's actual registry.
describe('ash publish against a registry', () => {
  let server: Server
  let port: number
  let registry: string

  beforeAll(async () => {
    const dir = await tempDir('ashlar-verdaccio-')
    const app = await runServer({
      self_path: dir,
      storage: join(dir, 'storage'),
      auth: { htpasswd: { file: join(dir, 'htpasswd'), max_users: 10 } },
      uplinks: {},
      packages: { '**': { access: '$all', publish: '$authenticated' } },
      log: { type: 'stdout', format: 'pretty', level: 'fatal' },
    } as never)
    server = app.listen(0)
    await once(server, 'listening')
    port = (server.address() as AddressInfo).port
    registry = `http://127.0.0.1:${port}/`

    const response = await fetch(`${registry}-/user/org.couchdb.user:ashlar`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'ashlar',
        password: 'ashlar-test-password',
      }),
    })
    const { token } = (await response.json()) as { token: string }
    // npm keys credentials by registry URL, exactly as it would for a real
    // registry in ~/.npmrc. This replaces the user's npm config for this test
    // file's process only. The scope line points somewhere else on purpose:
    // a user-level scope registry beats --registry, and publish must still
    // reach the universe's registry.
    const npmrc = join(dir, 'npmrc')
    await writeFile(
      npmrc,
      `//127.0.0.1:${port}/:_authToken=${token}\n@ashtest:registry=http://wrong.invalid/\n`,
    )
    process.env.npm_config_userconfig = npmrc
  }, 60_000)

  afterAll(() => {
    server?.close()
  })

  async function view(name: string, url = registry) {
    const result = await realExec(
      'npm',
      ['view', name, '--json', '--registry', url, `--@ashtest:registry=${url}`],
      { cwd: await tempDir() },
    )
    return JSON.parse(result.stdout)
  }

  it('builds and pushes what is missing, and a rerun has nothing to do', async () => {
    const universe = await makeUniverse({
      scope: '@ashtest',
      registry,
      env: ENV_DEFAULT_ID,
      libraries: ['smoke'],
    })
    await writeVersion(universe, 'smoke', 'hello', '0.0.1', { files: HELLO })

    const first = await runAsh(['publish'], { cwd: universe.root })
    expect(first.stderr).toBe('')
    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain('@ashtest/smoke.hello@0.0.1 (node')
    expect(first.stdout).toContain('  install\n  compile\n  manifest\n  push\n')
    expect(first.stdout).toContain(`Published 1 version to ${registry}.`)

    const published = await view('@ashtest/smoke.hello')
    expect(published).toMatchObject({
      version: '0.0.1',
      'dist-tags': { latest: '0.0.1' },
      ashlar: { kind: 'node', builtWith: ENV_DEFAULT_ID },
      exports: { '.': { default: './dist/index.js' } },
    })

    const again = await runAsh(['publish'], { cwd: universe.root })
    expect(again.stdout).toBe(
      `Nothing to publish: ${registry} has every version.\n`,
    )

    await writeVersion(universe, 'smoke', 'hello', '0.0.2', { files: HELLO })
    const next = await runAsh(['publish'], { cwd: universe.root })
    expect(next.stdout).toContain('Published 1 version')
    expect((await view('@ashtest/smoke.hello'))['dist-tags'].latest).toBe(
      '0.0.2',
    )
  }, 180_000)

  it('pushes a dependency before the block that installs it from the registry', async () => {
    const universe = await makeUniverse({
      scope: '@ashtest',
      registry,
      env: ENV_DEFAULT_ID,
      libraries: ['dep'],
    })
    await writeVersion(universe, 'dep', 'greet', '1.0.0', {
      manifest: { dependencies: { '@ashtest/dep.hello': '1.0.0' } },
      files: {
        'src/index.ts':
          "import { hello } from '@ashtest/dep.hello'\nexport const greet = (): string => hello('universe')\n",
      },
    })
    await writeVersion(universe, 'dep', 'hello', '1.0.0', { files: HELLO })

    const result = await runAsh(['publish'], { cwd: universe.root })
    expect(result.stderr).toBe('')
    expect(result.stdout.indexOf('dep.hello@1.0.0')).toBeLessThan(
      result.stdout.indexOf('dep.greet@1.0.0'),
    )
    expect(result.stdout).toContain('Published 2 versions')
    expect(await view('@ashtest/dep.greet')).toMatchObject({
      dependencies: { '@ashtest/dep.hello': '1.0.0' },
    })
  }, 180_000)

  it('surfaces npm refusing to publish without credentials', async () => {
    // Same registry under another URL, so npm finds no credentials for it.
    const unauthenticated = `http://localhost:${port}/`
    const universe = await makeUniverse({
      scope: '@ashtest',
      registry: unauthenticated,
      env: ENV_DEFAULT_ID,
      libraries: ['noauth'],
    })
    await writeVersion(universe, 'noauth', 'hello', '0.0.1', { files: HELLO })
    const result = await runAsh(['publish'], { cwd: universe.root })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('@ashtest/noauth.hello@0.0.1: push failed')
    expect(result.stderr).toMatch(/ENEEDAUTH|E401/)
  }, 180_000)
})
