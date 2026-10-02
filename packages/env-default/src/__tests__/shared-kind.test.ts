import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENV_DEFAULT_ID, envDefault } from '../index.ts'
import { buildAndTest, buildOnce, recordWrites } from '../test-build.ts'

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

// Versions recorded against env-default 0.1.0 must rebuild the same, so every
// file shared's tasks write stays byte for byte as it is (spec E3, E8).
describe('what the shared kind writes', () => {
  it('writes the same files at every step', async () => {
    const result = await recordWrites(
      'shared',
      {
        'src/index.ts': 'export {}\n',
        'src/__tests__/index.test.ts': '// a test\n',
      },
      {
        dependencies: { 'left-pad': '1.3.0' },
        devDependencies: { 'fast-check': '4.0.0' },
      },
    )
    expect(result).toMatchInlineSnapshot(`
      {
        "calls": [
          "pnpm install --ignore-scripts --ignore-workspace --prefer-offline --no-frozen-lockfile",
          "node_modules/.bin/tsc -p tsconfig.json",
          "node_modules/.bin/vitest run --config vitest.config.mjs",
        ],
        "files": {
          "compile .npmrc": "@test:registry=http://registry.invalid/
      ",
          "compile tsconfig.json": "{
        "compilerOptions": {
          "target": "ES2022",
          "module": "NodeNext",
          "moduleResolution": "NodeNext",
          "rootDir": "src",
          "outDir": "dist",
          "declaration": true,
          "strict": true,
          "skipLibCheck": true,
          "verbatimModuleSyntax": true,
          "rewriteRelativeImportExtensions": true,
          "lib": [
            "ES2022"
          ],
          "types": []
        },
        "include": [
          "src"
        ],
        "exclude": [
          "src/**/__tests__",
          "src/**/*.test.ts"
        ]
      }
      ",
          "install .npmrc": "@test:registry=http://registry.invalid/
      ",
          "install package.json": "{
        "name": "@test/smoke.hello",
        "version": "0.0.1",
        "dependencies": {
          "left-pad": "1.3.0"
        },
        "devDependencies": {
          "fast-check": "4.0.0",
          "typescript": "7.0.2",
          "vitest": "5.0.3",
          "vite": "8.3.1"
        },
        "ashlar": {
          "kind": "shared"
        },
        "type": "module"
      }
      ",
          "published package.json": "{
        "name": "@test/smoke.hello",
        "version": "0.0.1",
        "dependencies": {
          "left-pad": "1.3.0"
        },
        "devDependencies": {
          "fast-check": "4.0.0"
        },
        "ashlar": {
          "kind": "shared",
          "builtWith": "@ashlar/env-default@0.1.0"
        },
        "type": "module",
        "main": "./dist/index.js",
        "types": "./dist/index.d.ts",
        "exports": {
          ".": {
            "types": "./dist/index.d.ts",
            "default": "./dist/index.js"
          }
        },
        "files": [
          "dist"
        ]
      }
      ",
          "test .npmrc": "@test:registry=http://registry.invalid/
      ",
          "test tsconfig.json": "{
        "compilerOptions": {
          "target": "ES2022",
          "module": "NodeNext",
          "moduleResolution": "NodeNext",
          "rootDir": "src",
          "outDir": "dist",
          "declaration": true,
          "strict": true,
          "skipLibCheck": true,
          "verbatimModuleSyntax": true,
          "rewriteRelativeImportExtensions": true,
          "lib": [
            "ES2022"
          ],
          "types": []
        },
        "include": [
          "src"
        ],
        "exclude": [
          "src/**/__tests__",
          "src/**/*.test.ts"
        ]
      }
      ",
          "test vitest.config.mjs": "export default {
        test: { include: ['src/**/*.test.ts'], environment: 'node' },
      }
      ",
        },
        "listing": [
          ".npmrc",
          "package.json",
          "src",
          "tsconfig.json",
          "vitest.config.mjs",
        ],
      }
    `)
  })
})
