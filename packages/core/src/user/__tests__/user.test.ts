import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../../testing.ts'
import {
  defaultConfigDir,
  readUserConfig,
  updateUserConfig,
  userConfigPath,
} from '../index.ts'

describe('defaultConfigDir', () => {
  it('follows XDG_CONFIG_HOME, then ~/.config', () => {
    expect(defaultConfigDir({ XDG_CONFIG_HOME: '/xdg' }, '/home/ada')).toBe(
      join('/xdg', 'ashlar'),
    )
    expect(defaultConfigDir({}, '/home/ada')).toBe(
      join('/home/ada', '.config', 'ashlar'),
    )
  })
})

describe('user config', () => {
  it('is empty until something is saved', async () => {
    expect(await readUserConfig(join(await tempDir(), 'none'))).toEqual({})
  })

  it('creates its directory and keeps keys it does not know', async () => {
    const configDir = join(await tempDir(), 'ashlar')
    await updateUserConfig(configDir, { universe: '/u/one' })
    const file = userConfigPath(configDir)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...raw, theme: 'dark' }))

    await updateUserConfig(configDir, { universe: '/u/two' })
    expect(await readUserConfig(configDir)).toEqual({ universe: '/u/two' })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      universe: '/u/two',
      theme: 'dark',
    })
  })

  it('names the file when it is malformed', async () => {
    const configDir = await tempDir()
    await writeFile(userConfigPath(configDir), '{"universe": 42}')
    await expect(readUserConfig(configDir)).rejects.toThrow(
      `${userConfigPath(configDir)}: "universe" must be a path`,
    )
  })
})
