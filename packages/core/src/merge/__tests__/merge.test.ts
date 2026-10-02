import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Exec, realExec } from '../../exec/index.ts'
import { listBlockFiles } from '../../library/index.ts'
import { tempDir } from '../../testing.ts'
import { mergeBlock, type MergeResult, writeMerge } from '../index.ts'

type Files = Record<string, string | Buffer>

async function dirOf(files: Files): Promise<string> {
  const dir = await tempDir()
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return dir
}

// Merges ui.card: the workspace's change on 1.0.0 onto the universe's 1.0.5.
async function merge(
  sides: { base: Files; ours: Files; theirs: Files },
  exec: Exec = realExec,
): Promise<MergeResult> {
  return mergeBlock({
    key: 'ui.card',
    base: { dir: await dirOf(sides.base), version: '1.0.0' },
    ours: await dirOf(sides.ours),
    theirs: { dir: await dirOf(sides.theirs), version: '1.0.5' },
    exec,
  })
}

const text = (result: MergeResult, path: string) =>
  result.files.get(path)?.toString('utf8')

const lines = (...l: string[]) => `${l.join('\n')}\n`

describe('mergeBlock, file by file', () => {
  it('merges changes to different parts of a file', async () => {
    const result = await merge({
      base: { 'src/a.ts': lines('1', '2', '3', '4', '5') },
      ours: { 'src/a.ts': lines('ONE', '2', '3', '4', '5') },
      theirs: { 'src/a.ts': lines('1', '2', '3', '4', 'FIVE') },
    })
    expect(result.conflicts).toEqual([])
    expect(text(result, 'src/a.ts')).toBe(lines('ONE', '2', '3', '4', 'FIVE'))
  })

  it('marks a conflict with labels naming each side', async () => {
    const result = await merge({
      base: { 'src/a.ts': lines('1', '2', '3') },
      ours: { 'src/a.ts': lines('1', 'two', '3') },
      theirs: { 'src/a.ts': lines('1', 'TWO', '3') },
    })
    expect(result.conflicts).toEqual(['src/a.ts'])
    expect(text(result, 'src/a.ts')).toBe(
      lines(
        '1',
        '<<<<<<< workspace',
        'two',
        '||||||| ui.card@1.0.0 (base)',
        '2',
        '=======',
        'TWO',
        '>>>>>>> ui.card@1.0.5 (universe)',
        '3',
      ),
    )
  })

  it('takes the one side that changed, or what both agree on, without git', async () => {
    const noGit: Exec = async () => {
      throw new Error('git ran')
    }
    const result = await merge(
      {
        base: { 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c' },
        ours: { 'a.ts': 'A', 'b.ts': 'b', 'c.ts': 'C' },
        theirs: { 'a.ts': 'a', 'b.ts': 'B', 'c.ts': 'C' },
      },
      noGit,
    )
    expect(result.conflicts).toEqual([])
    expect([...result.files].map(([p, b]) => [p, b.toString()])).toEqual([
      ['a.ts', 'A'],
      ['b.ts', 'B'],
      ['c.ts', 'C'],
    ])
  })

  it('keeps files added on either side, and one added the same on both', async () => {
    const result = await merge({
      base: {},
      ours: { 'mine.ts': 'm', 'both.ts': 'same' },
      theirs: { 'theirs.ts': 't', 'both.ts': 'same' },
    })
    expect(result.conflicts).toEqual([])
    expect([...result.files.keys()]).toEqual([
      'both.ts',
      'mine.ts',
      'theirs.ts',
    ])
  })

  it('conflicts on a file added differently on both sides', async () => {
    const result = await merge({
      base: {},
      ours: { 'new.ts': lines('mine') },
      theirs: { 'new.ts': lines('theirs') },
    })
    expect(result.conflicts).toEqual(['new.ts'])
    expect(text(result, 'new.ts')).toBe(
      lines(
        '<<<<<<< workspace',
        'mine',
        '||||||| ui.card@1.0.0 (base)',
        '=======',
        'theirs',
        '>>>>>>> ui.card@1.0.5 (universe)',
      ),
    )
  })

  it('deletes a file deleted on one side and left alone on the other, or on both', async () => {
    const result = await merge({
      base: { 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c' },
      ours: { 'b.ts': 'b' },
      theirs: { 'a.ts': 'a' },
    })
    expect(result.conflicts).toEqual([])
    expect([...result.files.keys()]).toEqual([])
  })

  it('conflicts on a file deleted on one side and changed on the other', async () => {
    const result = await merge({
      base: { 'a.ts': lines('a') },
      ours: {},
      theirs: { 'a.ts': lines('A') },
    })
    expect(result.conflicts).toEqual(['a.ts'])
    expect(text(result, 'a.ts')).toBe(
      lines(
        '<<<<<<< workspace',
        '||||||| ui.card@1.0.0 (base)',
        'a',
        '=======',
        'A',
        '>>>>>>> ui.card@1.0.5 (universe)',
      ),
    )
  })

  it('keeps the workspace side of a binary conflict, with the universe side beside it', async () => {
    const png = (n: number) => Buffer.from([0x89, 0x50, 0, n])
    const result = await merge({
      base: { 'img/logo.png': png(1), 'img/one-side.png': png(1) },
      ours: { 'img/logo.png': png(2), 'img/one-side.png': png(1) },
      theirs: { 'img/logo.png': png(3), 'img/one-side.png': png(4) },
    })
    expect(result.conflicts).toEqual(['img/logo.png'])
    expect(result.files.get('img/logo.png')).toEqual(png(2))
    expect(result.files.get('img/one-side.png')).toEqual(png(4))
    expect([...result.sidecars]).toEqual([['img/.logo.png.from-1.0.5', png(3)]])
  })

  it('keeps a missing final newline and bytes that are not UTF-8', async () => {
    const latin = (s: string) => Buffer.from(s, 'latin1')
    const result = await merge({
      base: { 'a.txt': latin('caf\xe9\n2\n3\n4\nend') },
      ours: { 'a.txt': latin('CAF\xe9\n2\n3\n4\nend') },
      theirs: { 'a.txt': latin('caf\xe9\n2\n3\n4\nEND') },
    })
    expect(result.conflicts).toEqual([])
    expect(result.files.get('a.txt')).toEqual(latin('CAF\xe9\n2\n3\n4\nEND'))
  })
})

describe('mergeBlock, package.json', () => {
  const manifest = (version: string, rest: Record<string, unknown> = {}) =>
    `${JSON.stringify(
      {
        name: '@acme/ui.card',
        version,
        ...rest,
        ashlar: { kind: 'node', builtWith: `@acme/env@${version}` },
      },
      null,
      2,
    )}\n`

  it('merges fields changed on each side, taking the universe version and env', async () => {
    const result = await merge({
      base: { 'package.json': manifest('1.0.0') },
      ours: {
        'package.json': manifest('1.0.0', { dependencies: { zod: '^4.0.0' } }),
      },
      theirs: {
        'package.json': manifest('1.0.5', {
          devDependencies: { '@acme/ui.fixtures': '0.1.0' },
        }),
      },
    })
    expect(result.conflicts).toEqual([])
    expect(JSON.parse(text(result, 'package.json')!)).toEqual({
      name: '@acme/ui.card',
      version: '1.0.5',
      devDependencies: { '@acme/ui.fixtures': '0.1.0' },
      dependencies: { zod: '^4.0.0' },
      ashlar: { kind: 'node', builtWith: '@acme/env@1.0.5' },
    })
  })

  it('writes a merge that comes out as the tip byte for byte as the tip', async () => {
    const deps = { dependencies: { zod: '^4.0.0' } }
    const tip = manifest('1.0.5', deps)
    const result = await merge({
      base: { 'package.json': manifest('1.0.0') },
      ours: { 'package.json': manifest('1.0.0', deps) },
      theirs: { 'package.json': tip },
    })
    expect(text(result, 'package.json')).toBe(tip)
  })

  it.each([
    [
      'a pin moved two ways',
      { dependencies: { '@acme/ui.button': '1.0.1' } },
      { dependencies: { '@acme/ui.button': '1.0.2' } },
    ],
    ['the kind changed two ways', { kind: 'shared' }, { kind: 'react-client' }],
  ])('conflicts on %s, never picking one', async (_what, ours, theirs) => {
    const base = { dependencies: { '@acme/ui.button': '1.0.0' } }
    const side = (version: string, change: Record<string, unknown>) =>
      'kind' in change
        ? `${JSON.stringify({ name: '@acme/ui.card', version, ...base, ashlar: { kind: change.kind, builtWith: 'e' } }, null, 2)}\n`
        : manifest(version, change)
    const result = await merge({
      base: { 'package.json': manifest('1.0.0', base) },
      ours: { 'package.json': side('1.0.0', ours) },
      theirs: { 'package.json': side('1.0.5', theirs) },
    })
    expect(result.conflicts).toEqual(['package.json'])
    const merged = text(result, 'package.json')!
    expect(merged).toContain('<<<<<<< workspace\n')
    expect(merged).toContain('>>>>>>> ui.card@1.0.5 (universe)\n')
    expect(merged).toContain('"version": "1.0.5",\n')
  })
})

describe('writeMerge', () => {
  it('writes the merged files and sidecars and removes what the merge deleted', async () => {
    const dir = await dirOf({
      'package.json': '{}',
      'src/gone.ts': 'x',
      '.cache/kept': 'not a block file',
    })
    await writeMerge(
      {
        files: new Map([
          ['package.json', Buffer.from('{"a":1}')],
          ['src/new.ts', Buffer.from('n')],
        ]),
        conflicts: [],
        sidecars: new Map([['src/.new.ts.from-1.0.5', Buffer.from('u')]]),
      },
      dir,
    )
    expect(await listBlockFiles(dir)).toEqual(['package.json', 'src/new.ts'])
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{"a":1}')
    expect(await readFile(join(dir, 'src', '.new.ts.from-1.0.5'), 'utf8')).toBe(
      'u',
    )
    expect(await readFile(join(dir, '.cache', 'kept'), 'utf8')).toBe(
      'not a block file',
    )
  })
})
