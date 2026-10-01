// The user config: per-person settings that belong to no universe, kept in
// $XDG_CONFIG_HOME/ashlar/config.json (~/.config/ashlar/config.json by
// default). For now it records where this machine's universe is, which
// `ash setup` writes and every other command reads. Spec V7.

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { AshError } from '../errors.ts'
import { exists, isRecord, readJson, writeJson } from '../files.ts'

export const USER_CONFIG_FILE = 'config.json'

export interface UserConfig {
  // Absolute path of this machine's universe.
  readonly universe?: string
}

export function defaultConfigDir(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'ashlar')
}

export function userConfigPath(configDir: string): string {
  return join(configDir, USER_CONFIG_FILE)
}

export async function userConfigExists(configDir: string): Promise<boolean> {
  return exists(userConfigPath(configDir))
}

export async function readUserConfig(configDir: string): Promise<UserConfig> {
  const raw = await readRaw(configDir)
  const { universe } = raw
  if (universe !== undefined && typeof universe !== 'string') {
    throw new AshError(
      `${userConfigPath(configDir)}: "universe" must be a path`,
    )
  }
  return universe ? { universe } : {}
}

// Merges into the existing file, keeping any keys this version does not know.
export async function updateUserConfig(
  configDir: string,
  patch: UserConfig,
): Promise<void> {
  const raw = await readRaw(configDir)
  await mkdir(configDir, { recursive: true })
  await writeJson(userConfigPath(configDir), { ...raw, ...patch })
}

async function readRaw(configDir: string): Promise<Record<string, unknown>> {
  const file = userConfigPath(configDir)
  if (!(await exists(file))) return {}
  const raw = await readJson(file)
  if (!isRecord(raw)) throw new AshError(`${file}: expected a JSON object`)
  return raw
}
