import { access, cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import {
  type Exec,
  listLibraries,
  listVersions,
  realExec,
  runPipeline,
  type BlockVersion,
  type Task,
} from '@ashlar/core'
import { makeUniverse, writeVersion } from '@ashlar/core/testing'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ENV_DEFAULT_ID, envDefault, NODE_TOOLCHAIN } from '../index.ts'

describe('envDefault', () => {
  it('has an id that matches its package version', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    )
    expect(ENV_DEFAULT_ID).toBe(`${pkg.name}@${pkg.version}`)
  })
})

const node = envDefault.kinds.node!
const buildAndTest = [...node.build, ...node.test]

async function buildOnce(
  files: Readonly<Record<string, string>>,
  manifest = {},
  tasks: readonly Task[] = node.build,
  exec: Exec = realExec,
) {
  const universe = await makeUniverse({
    libraries: ['smoke'],
    env: ENV_DEFAULT_ID,
  })
  await writeVersion(universe, 'smoke', 'hello', '0.0.1', { files, manifest })
  const [block] = await listVersions(universe, await listLibraries(universe))
  const workDir = await mkdtemp(join(tmpdir(), 'ashlar-node-kind-'))
  // Each build installs a node_modules; do not leave them in tmp.
  onTestFinished(() => rm(workDir, { recursive: true, force: true }))
  await cp(block!.dir, workDir, { recursive: true })
  const run = runPipeline(
    tasks,
    {
      block: block as BlockVersion,
      envId: ENV_DEFAULT_ID,
      workDir,
      registries: universe.config.registries,
      exec,
    },
    () => {},
  )
  return { run, workDir }
}

describe('node kind', () => {
  it('compiles in isolation and writes the published manifest', async () => {
    const { run, workDir } = await buildOnce(
      {
        'src/index.ts':
          "import { greeting } from './greeting.ts'\nexport const hello = (n: string): string => `${greeting}, ${n}`\n",
        'src/greeting.ts': "export const greeting = 'Hello'\n",
        'src/__tests__/index.test.ts': 'this is not compiled',
      },
      { dependencies: {} },
    )
    await run

    const js = await readFile(join(workDir, 'dist', 'index.js'), 'utf8')
    expect(js).toMatch(/from ["']\.\/greeting\.js["']/)
    await access(join(workDir, 'dist', 'index.d.ts'))
    await expect(access(join(workDir, 'dist', '__tests__'))).rejects.toThrow()

    const manifest = JSON.parse(
      await readFile(join(workDir, 'package.json'), 'utf8'),
    )
    expect(manifest).toMatchObject({
      name: '@test/smoke.hello',
      version: '0.0.1',
      type: 'module',
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      },
      files: ['dist'],
      ashlar: { kind: 'node', builtWith: ENV_DEFAULT_ID },
    })
    expect(manifest.devDependencies).toBeUndefined()

    const { hello } = await import(join(workDir, 'dist', 'index.js'))
    expect(hello('world')).toBe('Hello, world')
  }, 120_000)

  it('fails the compile with what tsc said', async () => {
    const { run } = await buildOnce({
      'src/index.ts': 'export const n: number = "nope"\n',
    })
    await expect(run).rejects.toThrow(/compile failed:[\s\S]*TS2322/)
  }, 120_000)

  it('needs src/index.ts', async () => {
    const { run } = await buildOnce({ 'src/main.ts': 'export {}\n' })
    await expect(run).rejects.toThrow('needs src/index.ts')
  }, 120_000)

  it('builds and tests the block its template writes', async () => {
    const files = node.template({
      library: 'smoke',
      block: 'hello',
      name: '@test/smoke.hello',
    })
    const { run, workDir } = await buildOnce(files, {}, buildAndTest)
    await run
    const { hello } = await import(join(workDir, 'dist', 'index.js'))
    expect(hello('world')).toBe('Hello, world')
  }, 180_000)

  it('fails the test step with what vitest said', async () => {
    const { run } = await buildOnce(
      {
        'src/index.ts': 'export const two = (): number => 3\n',
        'src/__tests__/index.test.ts':
          "import { expect, it } from 'vitest'\nimport { two } from '../index.ts'\nit('adds', () => { expect(two()).toBe(2) })\n",
      },
      {},
      buildAndTest,
    )
    await expect(run).rejects.toThrow(/test failed:[\s\S]*expected 3 to be 2/)
  }, 180_000)

  it('fails a block with no tests before running anything', async () => {
    const calls: string[] = []
    const exec: Exec = async (command) => {
      calls.push(command)
      return { code: 0, stdout: '', stderr: '' }
    }
    const { run } = await buildOnce(
      { 'src/index.ts': 'export {}\n' },
      {},
      node.test,
      exec,
    )
    await expect(run).rejects.toThrow(
      'a node block needs at least one test, named src/**/*.test.ts',
    )
    expect(calls).toEqual([])
  })

  it('pins its toolchain exactly', () => {
    for (const version of Object.values(NODE_TOOLCHAIN)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })
})

// Versions already shipped record env-default 0.1.0, so every file node's
// tasks write must stay byte for byte as it is within that version (spec E3,
// E8). The fake exec reads the work dir at the moment each tool would run.
describe('what the node kind writes', () => {
  it('writes the same files at every step', async () => {
    const calls: string[] = []
    const files: Record<string, string> = {}
    const read = (dir: string, path: string) =>
      readFile(join(dir, path), 'utf8')
    const exec: Exec = async (command, args, { cwd }) => {
      const tool = isAbsolute(command) ? relative(cwd, command) : command
      calls.push(`${tool} ${args.join(' ')}`)
      if (tool === 'pnpm') {
        files['.npmrc'] = await read(cwd, '.npmrc')
        files['install package.json'] = await read(cwd, 'package.json')
      }
      if (tool.endsWith('tsc')) {
        files['tsconfig.json'] = await read(cwd, 'tsconfig.json')
      }
      if (tool.endsWith('vitest')) {
        files['vitest.config.mjs'] = await read(cwd, 'vitest.config.mjs')
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const { run, workDir } = await buildOnce(
      {
        'src/index.ts': 'export {}\n',
        'src/__tests__/index.test.ts': '// a test\n',
      },
      {
        dependencies: { 'left-pad': '1.3.0' },
        peerDependencies: { zod: '^4.0.0' },
        devDependencies: { 'fast-check': '4.0.0' },
      },
      buildAndTest,
      exec,
    )
    await run
    files['published package.json'] = await read(workDir, 'package.json')

    expect(calls).toEqual([
      'pnpm install --ignore-scripts --ignore-workspace --prefer-offline --no-frozen-lockfile',
      `${join('node_modules', '.bin', 'tsc')} -p tsconfig.json`,
      `${join('node_modules', '.bin', 'vitest')} run --config vitest.config.mjs`,
    ])
    expect((await readdir(workDir)).sort()).toEqual([
      '.npmrc',
      'package.json',
      'src',
      'tsconfig.json',
      'vitest.config.mjs',
    ])
    expect(files).toMatchInlineSnapshot(`
      {
        ".npmrc": "@test:registry=http://registry.invalid/
      ",
        "install package.json": "{
        "name": "@test/smoke.hello",
        "version": "0.0.1",
        "dependencies": {
          "left-pad": "1.3.0"
        },
        "peerDependencies": {
          "zod": "^4.0.0"
        },
        "devDependencies": {
          "fast-check": "4.0.0",
          "typescript": "6.0.3",
          "@types/node": "24.19.0",
          "vitest": "4.1.11"
        },
        "ashlar": {
          "kind": "node"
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
        "peerDependencies": {
          "zod": "^4.0.0"
        },
        "devDependencies": {
          "fast-check": "4.0.0"
        },
        "ashlar": {
          "kind": "node",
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
        "tsconfig.json": "{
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
          "types": [
            "node"
          ]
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
        "vitest.config.mjs": "export default {
        test: { include: ['src/**/*.test.ts'], environment: 'node' },
      }
      ",
      }
    `)
  })
})
