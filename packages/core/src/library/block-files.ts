// The files that make up a block: everything in its directory except any
// path segment starting with "." (tool state, or an .npmrc or .gitignore that
// would change what gets installed or committed), any node_modules, and a
// top-level dist/ from a build. Symlinks are refused, so a block can't reach
// outside itself (U2), and so are pnpm's settings, so it can't change how it
// installs (E1). Ship snapshots, copies, and compares blocks by this set.
// Spec S6.

import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { AshError } from '../errors.ts'

// pnpm reads its settings, overrides included, from this file at the top of
// the directory it installs in.
export const PNPM_SETTINGS_FILE = 'pnpm-workspace.yaml'

export function refusePnpmSettings(path: string): never {
  throw new AshError(
    `${path}: a block can't carry pnpm settings. Its env decides how it installs.`,
  )
}

export function isBlockFile(rel: string): boolean {
  const parts = rel.split(sep)
  return (
    parts[0] !== 'dist' &&
    !parts.some((part) => part.startsWith('.') || part === 'node_modules')
  )
}

// Paths relative to `dir`, sorted.
export async function listBlockFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  const walk = async (rel: string): Promise<void> => {
    const entries = await readdir(join(dir, rel), { withFileTypes: true })
    for (const entry of entries) {
      const path = rel ? join(rel, entry.name) : entry.name
      if (!isBlockFile(path)) continue
      if (path === PNPM_SETTINGS_FILE) refusePnpmSettings(join(dir, path))
      if (entry.isSymbolicLink()) {
        throw new AshError(
          `${join(dir, path)} is a symlink. A block's files must be its own.`,
        )
      }
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  await walk('')
  return files.sort()
}

export async function copyBlockFiles(from: string, to: string): Promise<void> {
  for (const path of await listBlockFiles(from)) {
    await mkdir(dirname(join(to, path)), { recursive: true })
    await copyFile(join(from, path), join(to, path))
  }
}

// The same block files with the same bytes. What else sits in either
// directory doesn't matter.
export async function sameBlockFiles(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    listBlockFiles(a),
    listBlockFiles(b),
  ])
  if (left.join('\n') !== right.join('\n')) return false
  for (const path of left) {
    const [x, y] = await Promise.all([
      readFile(join(a, path)),
      readFile(join(b, path)),
    ])
    if (!x.equals(y)) return false
  }
  return true
}
