import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../../testing.ts'
import {
  copyBlockFiles,
  isBlockFile,
  listBlockFiles,
  sameBlockFiles,
} from '../block-files.ts'

async function writeFiles(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  return dir
}

describe('block files', () => {
  it('leaves out dotfiles at any depth, node_modules, and a top-level dist', async () => {
    const dir = await writeFiles(await tempDir(), {
      'package.json': '{}',
      'src/index.ts': 'export {}',
      'src/dist/keep.ts': 'kept: only a top-level dist is build output',
      'src/.cache/x': 'tool state',
      '.npmrc': 'registry=http://registry.invalid/',
      '.gitignore': 'dist',
      'dist/index.js': 'build output',
      'node_modules/a/index.js': 'installed',
      'src/node_modules/b/index.js': 'installed',
    })
    expect(await listBlockFiles(dir)).toEqual([
      'package.json',
      'src/dist/keep.ts',
      'src/index.ts',
    ])
    expect(isBlockFile('src/.env')).toBe(false)
  })

  it('refuses a symlink', async () => {
    const dir = await writeFiles(await tempDir(), { 'src/index.ts': '' })
    await symlink('/etc/hosts', join(dir, 'src', 'hosts'))
    await expect(listBlockFiles(dir)).rejects.toThrow(
      "src/hosts is a symlink. A block's files must be its own.",
    )
  })

  it('refuses pnpm settings at the top of a block, not deeper', async () => {
    const dir = await writeFiles(await tempDir(), {
      'src/index.ts': '',
      'pnpm-workspace.yaml': 'overrides: {}',
    })
    await expect(listBlockFiles(dir)).rejects.toThrow(
      "pnpm-workspace.yaml: a block can't carry pnpm settings. Its env decides how it installs.",
    )
    const nested = await writeFiles(await tempDir(), {
      'fixtures/pnpm-workspace.yaml': 'packages: []',
    })
    expect(await listBlockFiles(nested)).toEqual([
      'fixtures/pnpm-workspace.yaml',
    ])
  })

  it('copies only block files', async () => {
    const from = await writeFiles(await tempDir(), {
      'src/index.ts': 'export {}',
      '.npmrc': 'x',
    })
    const to = join(await tempDir(), 'copy')
    await copyBlockFiles(from, to)
    expect(await listBlockFiles(to)).toEqual(['src/index.ts'])
    expect(await sameBlockFiles(from, to)).toBe(true)
  })

  it('compares paths and bytes, ignoring what is not a block file', async () => {
    const a = await writeFiles(await tempDir(), { 'src/index.ts': 'one' })
    const b = await writeFiles(await tempDir(), {
      'src/index.ts': 'one',
      'node_modules/x/index.js': 'ignored',
    })
    expect(await sameBlockFiles(a, b)).toBe(true)
    await writeFile(join(b, 'src', 'index.ts'), 'two')
    expect(await sameBlockFiles(a, b)).toBe(false)
    await writeFile(join(b, 'src', 'index.ts'), 'one')
    await writeFile(join(b, 'src', 'extra.ts'), '')
    expect(await sameBlockFiles(a, b)).toBe(false)
  })
})
