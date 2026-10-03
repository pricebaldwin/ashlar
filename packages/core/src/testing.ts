// Test helpers for core, the envs, and the CLI. Not tests themselves, and not
// part of the public API: exported as @ashlar/core/testing so other packages'
// tests can build fixtures the same way.

import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Env } from './env/index.ts'
import { AshError } from './errors.ts'
import { realExec, run } from './exec/index.ts'
import { writeJson } from './files.ts'
import { packageName } from './identity/index.ts'
import { createLibrary, versionLabel } from './library/index.ts'
import type { Task } from './pipeline/index.ts'
import type { Registry } from './publish/index.ts'
import { createUniverse, type Universe } from './universe/index.ts'

// Real path, since macOS's tmpdir is a symlink and paths get compared.
export async function tempDir(prefix = 'ashlar-test-'): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)))
}

// Commits in tests ignore the machine's git config (signing, hooks, identity)
// and use a fixed identity instead.
export function hermeticGit(): void {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_AUTHOR_NAME = 'Ashlar Test'
  process.env.GIT_AUTHOR_EMAIL = 'test@ashlar.invalid'
  process.env.GIT_COMMITTER_NAME = 'Ashlar Test'
  process.env.GIT_COMMITTER_EMAIL = 'test@ashlar.invalid'
}

export const TEST_ENV_ID = '@ashlar/env-test@1.0.0'

export type TestStep = 'build' | 'test'

// An env whose `node` kind runs no tools, so ship and create can be tested
// without installs. Each step records "<step> <label>" in `seen`, its fast
// dev steps "dev <step> <label>", and `fail` can make a step fail by
// returning a reason.
export function testEnv(
  opts: {
    readonly seen?: string[]
    readonly fail?: (step: TestStep, label: string) => string | undefined
    // Gives the node kind stories, and the env a preview that runs no tool:
    // its one file is the context it was given, as JSON.
    readonly stories?: boolean
  } = {},
): Env {
  const step = (name: TestStep, prefix = ''): Task => ({
    name,
    async run(ctx) {
      const label = versionLabel(ctx.block)
      opts.seen?.push(`${prefix}${name} ${label}`)
      const reason = opts.fail?.(name, label)
      if (reason) throw new AshError(reason)
    },
  })
  return {
    id: TEST_ENV_ID,
    kinds: {
      node: {
        description: 'Runs no tools',
        build: [step('build')],
        test: [step('test')],
        template: ({ name }) => ({
          'src/index.ts': `export const name = '${name}'\n`,
          'src/__tests__/index.test.ts': `// tests ${name}\n`,
        }),
        dev: {
          toolchain: {},
          peers: {},
          files: ({ blockDir }) => ({
            'dev.json': `{"block":"${blockDir}"}\n`,
          }),
          build: [step('build', 'dev ')],
          test: [step('test', 'dev ')],
          ...(opts.stories && {
            stories: {
              dir: 'stories',
              suffixes: ['.stories.tsx'],
              toolchain: {},
            },
          }),
        },
      },
    },
    ...(opts.stories && {
      preview: {
        name: 'Preview',
        toolchain: {},
        output: ['index.json'],
        appConfigs: ['app.config.js'],
        files: (ctx) => ({
          'preview.json': `${JSON.stringify(ctx, null, 2)}\n`,
        }),
        serve: ({ port, interactive }) => ({
          command: 'node_modules/.bin/preview',
          args: [
            'serve',
            ...(port === undefined ? [] : [`--port=${port}`]),
            ...(interactive ? [] : ['--ci']),
          ],
        }),
        build: ({ outDir }) => ({
          command: 'node_modules/.bin/preview',
          args: ['build', outDir],
        }),
      },
    }),
  }
}

// A universe with the given libraries, in a fresh temp directory.
export async function makeUniverse(
  opts: {
    readonly scope?: string
    readonly registry?: string
    readonly env?: string
    readonly libraries?: readonly string[]
  } = {},
): Promise<Universe> {
  hermeticGit()
  const universe = await createUniverse({
    dir: join(await tempDir(), 'universe'),
    scope: opts.scope ?? '@test',
    registry: opts.registry ?? 'http://registry.invalid/',
    env: opts.env ?? TEST_ENV_ID,
    exec: realExec,
  })
  for (const name of opts.libraries ?? []) {
    await createLibrary({ universe, name, exec: realExec })
  }
  return universe
}

// Writes a version directory by hand, the way ship will later. `files` are
// paths relative to the version directory.
export async function writeVersion(
  universe: Universe,
  library: string,
  block: string,
  version: string,
  opts: {
    readonly kind?: string
    readonly manifest?: Record<string, unknown>
    readonly files?: Readonly<Record<string, string | Uint8Array>>
  } = {},
): Promise<string> {
  const dir = join(universe.root, library, block, version)
  await mkdir(dir, { recursive: true })
  await writeJson(join(dir, 'package.json'), {
    name: packageName(universe.config.scope, library, block),
    version,
    ...opts.manifest,
    ashlar: { kind: opts.kind ?? 'node', ...(opts.manifest?.ashlar as object) },
  })
  for (const [path, text] of Object.entries(opts.files ?? {})) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  return dir
}

// Gives a universe an upstream: a bare clone in a temp directory, as origin,
// with main tracking it. Returns the bare repo's path.
export async function addRemote(universe: Universe): Promise<string> {
  const remote = join(await tempDir(), 'remote.git')
  const git = (args: string[], cwd = universe.root) =>
    run(realExec, 'git', args, { cwd })
  await git(['clone', '--quiet', '--bare', universe.root, remote])
  await git(['remote', 'add', 'origin', remote])
  await git(['push', '--quiet', '--set-upstream', 'origin', 'main'])
  return remote
}

// A second checkout of a remote, for pushing commits the universe lacks.
export async function cloneRemote(remote: string): Promise<string> {
  const dir = join(await tempDir(), 'clone')
  await run(realExec, 'git', ['clone', '--quiet', remote, dir], {
    cwd: dirname(dir),
  })
  return dir
}

// A registry in memory: `have` lists the versions it holds, and `pushed`
// and `asked` record what was published and looked up. `tarballs` maps
// name@version to a tarball on disk, for downloads.
export type FakeRegistry = Registry & {
  pushed: string[]
  asked: string[]
  tarballs: Map<string, string>
}

export function fakeRegistry(
  have: Record<string, string[]>,
  latest: Record<string, string> = {},
): FakeRegistry {
  const pushed: string[] = []
  const asked: string[] = []
  const tarballs = new Map<string, string>()
  return {
    url: 'http://fake.invalid/',
    pushed,
    asked,
    tarballs,
    async info(name) {
      asked.push(name)
      return { versions: new Set(have[name] ?? []), latest: latest[name] }
    },
    async download(name, version, dest) {
      const from = tarballs.get(`${name}@${version}`)
      if (!from) throw new AshError(`${name}@${version} is not in this fake`)
      await mkdir(dest, { recursive: true })
      const to = join(dest, basename(from))
      await copyFile(from, to)
      return to
    },
    async publish(dir, { tag }) {
      const manifest = JSON.parse(
        await readFile(join(dir, 'package.json'), 'utf8'),
      )
      pushed.push(`${manifest.name}@${manifest.version}:${tag}`)
      have[manifest.name] = [...(have[manifest.name] ?? []), manifest.version]
    },
  }
}
