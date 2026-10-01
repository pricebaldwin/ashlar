import { access, readdir, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { AshError, type Kind, run, type Task } from '@ashlar/core'

// Exact toolchain versions (spec E1). The isolated build installs these next
// to the block's own dependencies, so a version rebuilt later gets the same
// tools, and nothing comes from this repo's own node_modules. Changing one
// means a new env version (spec E8).
export const NODE_TOOLCHAIN = {
  typescript: '6.0.3',
  '@types/node': '24.19.0',
  vitest: '4.1.11',
} as const

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    rootDir: 'src',
    outDir: 'dist',
    declaration: true,
    strict: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
    // Block source imports siblings as './x.ts'; the output says './x.js'.
    rewriteRelativeImportExtensions: true,
    types: ['node'],
  },
  include: ['src'],
  exclude: ['src/**/__tests__', 'src/**/*.test.ts'],
}

// Installs only the block's declared dependencies plus the toolchain (spec
// B2). pnpm's strict node_modules means an undeclared import fails here
// instead of working by accident, which keeps U2 honest.
const install: Task = {
  name: 'install',
  async run(ctx) {
    const npmrc = Object.entries(ctx.registries)
      .map(([scope, url]) => `${scope}:registry=${url}\n`)
      .join('')
    await writeFile(join(ctx.workDir, '.npmrc'), npmrc)
    await writeJson(join(ctx.workDir, 'package.json'), {
      ...ctx.block.manifest,
      type: 'module',
      devDependencies: {
        ...ctx.block.manifest.devDependencies,
        ...NODE_TOOLCHAIN,
      },
    })
    // --ignore-scripts: no lifecycle script runs on this machine, the block's
    // or a dependency's. --no-frozen-lockfile: version directories carry no
    // lockfile, and pnpm defaults to frozen when CI is set.
    await run(
      ctx.exec,
      'pnpm',
      [
        'install',
        '--ignore-scripts',
        '--ignore-workspace',
        '--prefer-offline',
        '--no-frozen-lockfile',
      ],
      { cwd: ctx.workDir },
    )
  },
}

const compile: Task = {
  name: 'compile',
  async run(ctx) {
    try {
      await access(join(ctx.workDir, 'src', 'index.ts'))
    } catch {
      throw new AshError('a node block needs src/index.ts as its entry point')
    }
    await writeJson(join(ctx.workDir, 'tsconfig.json'), TSCONFIG)
    await run(
      ctx.exec,
      join(ctx.workDir, 'node_modules', '.bin', 'tsc'),
      ['-p', 'tsconfig.json'],
      {
        cwd: ctx.workDir,
      },
    )
  },
}

// Generated like the tsconfig, so a block never carries its own (spec E1).
const VITEST_CONFIG = `export default {
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
}
`

// Spec U1, B3: a block has tests, and they pass before it ships. A block
// with none fails rather than shipping untested.
const test: Task = {
  name: 'test',
  async run(ctx) {
    if ((await findTests(join(ctx.workDir, 'src'))).length === 0) {
      throw new AshError(
        'a node block needs at least one test, named src/**/*.test.ts',
      )
    }
    await writeFile(join(ctx.workDir, 'vitest.config.mjs'), VITEST_CONFIG)
    await run(
      ctx.exec,
      join(ctx.workDir, 'node_modules', '.bin', 'vitest'),
      ['run', '--config', 'vitest.config.mjs'],
      { cwd: ctx.workDir },
    )
  },
}

async function findTests(src: string): Promise<string[]> {
  try {
    const paths = await readdir(src, { recursive: true })
    return paths.filter(
      (p) => p.endsWith('.test.ts') && !p.split(sep).includes('node_modules'),
    )
  } catch {
    return []
  }
}

// Writes the manifest that gets published: the block's own, plus the output
// layout this kind produces and the env it was built with (spec E3). The
// toolchain added for the install is left out.
const manifest: Task = {
  name: 'manifest',
  async run(ctx) {
    await writeJson(join(ctx.workDir, 'package.json'), {
      ...ctx.block.manifest,
      type: 'module',
      main: './dist/index.js',
      types: './dist/index.d.ts',
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      },
      files: ['dist'],
      ashlar: { ...ctx.block.manifest.ashlar, builtWith: ctx.envId },
    })
  },
}

export const nodeKind: Kind = {
  build: [install, compile, manifest],
  test: [test],
  template: ({ name }) => ({
    'src/index.ts': `// ${name}

export function hello(who: string): string {
  return \`Hello, \${who}\`
}
`,
    'src/__tests__/index.test.ts': `import { expect, it } from 'vitest'
import { hello } from '../index.ts'

it('greets', () => {
  expect(hello('world')).toBe('Hello, world')
})
`,
  }),
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}
