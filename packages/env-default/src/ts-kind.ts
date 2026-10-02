// A kind built with tsc and tested with vitest. The kinds differ only in what
// they pass here: the toolchain, the generated config, the peers they
// publish, and the template. Spec E1, K2, B2, B3, U1, D2.

import { access, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import {
  AshError,
  type BlockManifest,
  type Kind,
  run,
  type Task,
} from '@ashlar/core'

export interface TsKindOptions {
  // As error messages say it: "a node block needs ...".
  readonly name: string
  readonly description: Kind['description']
  // Exact versions, installed as devDependencies for the build (E1).
  readonly toolchain: Readonly<Record<string, string>>
  readonly compilerOptions: Readonly<Record<string, unknown>>
  // What makes a file under src/ a test, like ".test.ts". Tests are left out
  // of the compile.
  readonly testSuffixes: readonly string[]
  // Generated before vitest runs, by path. Must include vitest.config.mjs.
  readonly testConfig: Readonly<Record<string, string>>
  // Published as peerDependencies. The env provides them, so every block of
  // the kind agrees on them (E7) and a block may not declare them itself.
  readonly peers?: Readonly<Record<string, string>>
  // Fails the compile when the output imports a relative path that is not in
  // dist/, like a CSS file tsc does not copy. Node predates it (spec E8).
  readonly checkImports?: boolean
  // The kinds of block this kind may pin (open question 13). A policy for
  // new versions, not build output, so it can join an env version.
  readonly mayPin?: readonly string[]
  readonly template: Kind['template']
}

// What every kind's tsconfig starts from: ESM and .d.ts from src/ to dist/.
export const COMPILER_OPTIONS = {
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
} as const

export function tsKind(opts: TsKindOptions): Kind {
  const block = `a ${opts.name} block`
  const testGlobs = opts.testSuffixes.map((s) => `src/**/*${s}`)

  // Installs only the block's declared dependencies plus the toolchain (spec
  // B2). pnpm's strict node_modules means an undeclared import fails here
  // instead of working by accident, which keeps U2 honest.
  const install: Task = {
    name: 'install',
    async run(ctx) {
      if (opts.peers) refuseProvided(ctx.block.manifest, opts.peers, block)
      const npmrc = Object.entries(ctx.registries)
        .map(([scope, url]) => `${scope}:registry=${url}\n`)
        .join('')
      await writeFile(join(ctx.workDir, '.npmrc'), npmrc)
      await writeJson(join(ctx.workDir, 'package.json'), {
        ...ctx.block.manifest,
        type: 'module',
        devDependencies: {
          ...ctx.block.manifest.devDependencies,
          ...opts.toolchain,
        },
      })
      // --ignore-scripts: no lifecycle script runs on this machine, the
      // block's or a dependency's. --no-frozen-lockfile: version directories
      // carry no lockfile, and pnpm defaults to frozen when CI is set.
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
        throw new AshError(`${block} needs src/index.ts as its entry point`)
      }
      // Generated, so a block never carries its own (spec E1).
      await writeJson(join(ctx.workDir, 'tsconfig.json'), {
        compilerOptions: opts.compilerOptions,
        include: ['src'],
        exclude: ['src/**/__tests__', ...testGlobs],
      })
      await run(
        ctx.exec,
        join(ctx.workDir, 'node_modules', '.bin', 'tsc'),
        ['-p', 'tsconfig.json'],
        { cwd: ctx.workDir },
      )
      if (opts.checkImports) {
        await checkImports(join(ctx.workDir, 'dist'), block)
      }
    },
  }

  // Spec U1, B3: a block has tests, and they pass before it ships. A block
  // with none fails rather than shipping untested.
  const test: Task = {
    name: 'test',
    async run(ctx) {
      const src = join(ctx.workDir, 'src')
      if ((await findFiles(src, opts.testSuffixes)).length === 0) {
        throw new AshError(
          `${block} needs at least one test, named ${testGlobs.join(' or ')}`,
        )
      }
      for (const [path, text] of Object.entries(opts.testConfig)) {
        await writeFile(join(ctx.workDir, path), text)
      }
      await run(
        ctx.exec,
        join(ctx.workDir, 'node_modules', '.bin', 'vitest'),
        ['run', '--config', 'vitest.config.mjs'],
        { cwd: ctx.workDir },
      )
    },
  }

  // Writes the manifest that gets published: the block's own, plus the output
  // layout this kind produces, its peers, and the env it was built with (spec
  // E3). The toolchain added for the install is left out.
  const manifest: Task = {
    name: 'manifest',
    async run(ctx) {
      await writeJson(join(ctx.workDir, 'package.json'), {
        ...ctx.block.manifest,
        ...(opts.peers && {
          peerDependencies: {
            ...ctx.block.manifest.peerDependencies,
            ...opts.peers,
          },
        }),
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

  return {
    description: opts.description,
    build: [install, compile, manifest],
    test: [test],
    ...(opts.mayPin && { mayPin: opts.mayPin }),
    template: opts.template,
  }
}

// A second copy of a peer like React in one app is what D2 rules out, so the
// env's peers are its alone to declare.
function refuseProvided(
  manifest: BlockManifest,
  peers: Readonly<Record<string, string>>,
  block: string,
): void {
  const declared = [
    manifest.dependencies,
    manifest.peerDependencies,
    manifest.devDependencies,
  ].flatMap((deps) => Object.keys(deps ?? {}))
  const names = Object.keys(peers)
  const found = names.filter((name) => declared.includes(name))
  if (found.length > 0) {
    throw new AshError(
      `${block} gets ${names.join(' and ')} from its env; remove ${found.join(' and ')} from its package.json`,
    )
  }
}

// tsc emits imports as written but copies only what it compiles, so a
// relative import of anything else, like './button.css', compiles (given a
// `declare module '*.css'`) and is then missing from the published package.
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g

async function checkImports(dist: string, block: string): Promise<void> {
  for (const file of await findFiles(dist, ['.js'])) {
    const text = await readFile(join(dist, file), 'utf8')
    for (const [, path] of text.matchAll(RELATIVE_IMPORT)) {
      try {
        await access(join(dist, dirname(file), path!))
      } catch {
        throw new AshError(
          `${block} can't import ${path}: only TypeScript is built, so it would be missing from the package`,
        )
      }
    }
  }
}

// Paths under dir, relative to it, ending in one of the suffixes.
async function findFiles(
  dir: string,
  suffixes: readonly string[],
): Promise<string[]> {
  try {
    const paths = await readdir(dir, { recursive: true })
    return paths.filter(
      (p) =>
        suffixes.some((s) => p.endsWith(s)) &&
        !p.split(sep).includes('node_modules'),
    )
  } catch {
    return []
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}
