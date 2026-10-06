// Small file helpers shared by the concerns that read and write JSON configs.

import { access, readFile, writeFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { AshError } from './errors.ts'

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new AshError(`${path} is not valid JSON: ${(error as Error).message}`)
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Whether `path` is `parent` or inside it. Both must be resolved paths.
export function isWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}${sep}`)
}
