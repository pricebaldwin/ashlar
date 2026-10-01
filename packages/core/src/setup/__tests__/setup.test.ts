import { describe, expect, it } from 'vitest'
import { AshError } from '../../errors.ts'
import type { Exec, ExecResult } from '../../exec/index.ts'
import { checkRegistryLogin, checkToolchain } from '../index.ts'

function machine(tools: Record<string, Partial<ExecResult> | 'missing'>): Exec {
  return async (command) => {
    const tool = tools[command]
    if (!tool || tool === 'missing') {
      throw new AshError(`could not run ${command}: not found on PATH`)
    }
    return { code: 0, stdout: '', stderr: '', ...tool }
  }
}

describe('checkToolchain', () => {
  it('reports each tool and its version', async () => {
    const exec = machine({
      git: { stdout: 'git version 2.54.0 (Apple Git-157)\n' },
      node: { stdout: 'v24.15.0\n' },
      npm: { stdout: '10.9.8\n' },
      pnpm: { stdout: '11.20.0\n' },
    })
    expect(await checkToolchain(exec, '/')).toEqual([
      { name: 'git', ok: true, detail: '2.54.0' },
      { name: 'node', ok: true, detail: '24.15.0' },
      { name: 'npm', ok: true, detail: '10.9.8' },
      { name: 'pnpm', ok: true, detail: '11.20.0' },
    ])
  })

  it('flags an old Node and a missing tool', async () => {
    const exec = machine({
      git: { stdout: 'git version 2.54.0\n' },
      node: { stdout: 'v22.22.3\n' },
      npm: { stdout: '10.9.8\n' },
      pnpm: 'missing',
    })
    const checks = await checkToolchain(exec, '/')
    expect(checks[1]).toEqual({
      name: 'node',
      ok: false,
      detail: '22.22.3, but Ashlar needs 24 or newer',
    })
    expect(checks[3]).toEqual({
      name: 'pnpm',
      ok: false,
      detail: 'not found on PATH',
    })
  })
})

describe('checkRegistryLogin', () => {
  const url = 'https://registry.example.com/'
  const npm =
    (result: Partial<ExecResult>): Exec =>
    async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      ...result,
    })

  it('says who npm is logged in as', async () => {
    const check = await checkRegistryLogin(npm({ stdout: 'ada\n' }), url)
    expect(check).toEqual({ name: url, ok: true, detail: 'logged in as ada' })
  })

  it('gives the login command when npm has no credentials', async () => {
    const check = await checkRegistryLogin(
      npm({
        code: 1,
        stderr: 'npm error code E401\nnpm error 401 Unauthorized',
      }),
      url,
    )
    expect(check.ok).toBe(false)
    expect(check.detail).toContain(`npm login --registry ${url}`)
  })

  it('reports a registry it could not reach without blaming the login', async () => {
    const check = await checkRegistryLogin(
      npm({
        code: 1,
        stderr:
          'npm error code ENOTFOUND\nnpm error getaddrinfo ENOTFOUND registry.example.com',
      }),
      url,
    )
    expect(check.detail).toBe(
      'could not check the login: npm error getaddrinfo ENOTFOUND registry.example.com',
    )
  })
})
