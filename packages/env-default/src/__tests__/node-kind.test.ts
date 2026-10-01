import { access, cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
