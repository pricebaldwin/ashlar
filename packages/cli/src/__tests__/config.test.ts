import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

describe('ash config', () => {
  it('shows the path and says to run setup on a new machine', async () => {
    const configDir = join(await tempDir(), 'ashlar')
    const result = await runAsh(['config'], { configDir, cwd: await tempDir() })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        `Config file  ${join(configDir, 'config.json')} (not created yet)`,
        'Universe     none. Run `ash setup` to create or clone one.',
        '',
      ].join('\n'),
    )
  })

  it('shows the universe setup recorded and its settings', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      registry: 'https://registry.example.com',
    })
    const file = join(universe.root, 'ashlar.universe.json')
    const registries = {
      '@other': 'https://other.example.com/',
      ...universe.config.registries,
    }
    await writeFile(file, JSON.stringify({ ...universe.config, registries }))
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const result = await runAsh(['config'], { configDir, cwd: await tempDir() })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        `Config file  ${join(configDir, 'config.json')}`,
        `Universe     ${universe.root}`,
        'Scope        @acme',
        'Registries   @acme https://registry.example.com/ (publishes here)',
        '             @other https://other.example.com/',
        'Env          @ashlar/env-test@1.0.0',
        'Publish      on-ship',
        '',
      ].join('\n'),
    )
  })

  it('says when the directory it runs in overrides the config file', async () => {
    const configured = await makeUniverse({ scope: '@there' })
    const here = await makeUniverse({ scope: '@here' })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: configured.root })
    const result = await runAsh(['config'], { configDir, cwd: here.root })
    expect(result.stdout).toContain(
      `Universe     ${here.root} (this directory; the config file names ${configured.root})`,
    )
    expect(result.stdout).toContain('Scope        @here')
  })

  it('prints only the path with --path', async () => {
    const configDir = await tempDir()
    const result = await runAsh(['config', '--path'], { configDir })
    expect(result.stdout).toBe(`${join(configDir, 'config.json')}\n`)
  })

  it('shows what it can, then fails, when the universe is gone', async () => {
    const configDir = await tempDir()
    const gone = join(await tempDir(), 'gone')
    await updateUserConfig(configDir, { universe: gone })
    const result = await runAsh(['config'], { configDir, cwd: await tempDir() })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(`Universe     ${gone}`)
    expect(result.stderr).toContain(`${gone} is not a universe any more`)
  })

  it('fails naming the file when the config is malformed', async () => {
    const configDir = await tempDir()
    await writeFile(join(configDir, 'config.json'), '{"universe": 42}')
    const result = await runAsh(['config'], { configDir })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('"universe" must be a path')
  })
})
