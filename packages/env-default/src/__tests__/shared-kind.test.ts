import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENV_DEFAULT_ID, envDefault } from '../index.ts'
import { buildAndTest, buildOnce } from '../test-build.ts'

const shared = envDefault.kinds.shared!

describe('shared kind', () => {
  it('builds and tests the block its template writes', async () => {
    const files = shared.template({
      library: 'smoke',
      block: 'hello',
      name: '@test/smoke.hello',
    })
    const { run, workDir } = await buildOnce('shared', files, {
      tasks: buildAndTest('shared'),
    })
    await run

    const { hello } = await import(join(workDir, 'dist', 'index.js'))
    expect(hello('world')).toBe('Hello, world')
    const manifest = JSON.parse(
      await readFile(join(workDir, 'package.json'), 'utf8'),
    )
    expect(manifest).toMatchObject({
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      },
      ashlar: { kind: 'shared', builtWith: ENV_DEFAULT_ID },
    })
    expect(manifest.peerDependencies).toBeUndefined()
    expect(manifest.devDependencies).toBeUndefined()
  }, 180_000)

  it('compiles against the language alone, without Node', async () => {
    const { run } = await buildOnce('shared', {
      'src/index.ts':
        'export const mode = process.env.MODE\nexport const log = (s: string) => console.log(s)\n',
    })
    // TS2591: process needs Node's types. TS2584: console needs the DOM's.
    await expect(run).rejects.toThrow(
      /compile failed:[\s\S]*TS2591[\s\S]*TS2584/,
    )
  }, 120_000)

  it('follows relative imports between its own files', async () => {
    const { run, workDir } = await buildOnce('shared', {
      'src/index.ts':
        "export { greeting } from './words/greeting.ts'\nexport * from './words/index.ts'\n",
      'src/words/greeting.ts': "export const greeting = 'Hello'\n",
      'src/words/index.ts':
        "export { greeting as hi } from '../words/greeting.ts'\n",
    })
    await run
    const { greeting, hi } = await import(join(workDir, 'dist', 'index.js'))
    expect([greeting, hi]).toEqual(['Hello', 'Hello'])
  }, 120_000)

  it('fails an import of a file tsc does not build', async () => {
    const { run } = await buildOnce('shared', {
      'src/index.ts': "import './data.txt'\nexport {}\n",
      'src/data.txt': 'words\n',
      // Enough to quiet tsc, which would otherwise catch it (TS2882).
      'src/text.d.ts': "declare module '*.txt' {}\n",
    })
    await expect(run).rejects.toThrow(
      "a shared block can't import ./data.txt: only TypeScript is built",
    )
  }, 120_000)
})
