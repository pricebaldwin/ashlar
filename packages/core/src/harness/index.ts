// The workspace harness: what lets an app at the workspace root, the editor,
// and the fast build and test use workspace blocks as source, in place. It is
// a pnpm workspace in .ashlar/harness/ with one dev package per block, named
// as the block, whose src/ links to the block's own and which installs the
// block's dependencies and its kind's toolchain. Each block's node_modules
// links to its dev package's, so the block's own imports resolve from where
// its files really are, and the app's package.json links each dev package by
// name. All of it is generated and gitignored but pnpm's lockfile, which is
// committed so every install of the harness, a teammate's or CI's, gets the
// same versions; the block's link never ships, since block files leave out
// node_modules (S6). Spec W3, B1.

import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { intersects, validRange } from 'semver'
import { kindPinProblem } from '../deps/index.ts'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import { type Exec, run } from '../exec/index.ts'
import { exists, isRecord, readJson } from '../files.ts'
import { loadGraph, pinsOf } from '../graph/index.ts'
import {
  type BlockRef,
  bumpVersion,
  FIRST_BASE,
  packageName,
} from '../identity/index.ts'
import {
  type BlockVersion,
  findLibrary,
  parseBlockManifest,
} from '../library/index.ts'
import { type PipelineEvent, runPipeline } from '../pipeline/index.ts'
import type { Registry } from '../publish/index.ts'
import { selectBlocks } from '../ship/index.ts'
import type { Universe } from '../universe/index.ts'
import {
  BLOCKS_DIR,
  listWorkspaceBlocks,
  WORKSPACE_DIR,
  type Workspace,
} from '../workspace/index.ts'

export const HARNESS_DIR = 'harness'
const PACKAGES_DIR = 'packages'
const PREVIEW_DIR = 'preview'
const STATE_FILE = 'state.json'
const LOCKFILE = 'pnpm-lock.yaml'
// Raised when the layout changes, so an older harness is rewritten and
// installed again.
const FORMAT = 2

// The harness lockfile, from the workspace root: the one generated file a
// workspace commits.
export const HARNESS_LOCKFILE = `${WORKSPACE_DIR}/${HARNESS_DIR}/${LOCKFILE}`

// The settings the lockfile records, or that a frozen install checks it
// against, set on the command line because pnpm lets the environment
// (pnpm_config_*) override pnpm-workspace.yaml but not the command line.
// Without them a user's own pnpm config fails a frozen install with
// ERR_PNPM_LOCKFILE_CONFIG_MISMATCH, or lays node_modules out so the blocks'
// links find nothing.
const PNPM_SETTINGS = [
  '--config.auto-install-peers=true',
  '--config.exclude-links-from-lockfile=false',
  '--config.inject-workspace-packages=false',
  '--config.node-linker=isolated',
]

// What a new block may pin another new block at: the first version a ship
// gives it (S4).
const FIRST_VERSIONS = (['patch', 'minor', 'major'] as const).map((bump) =>
  bumpVersion(FIRST_BASE, bump),
)

export function harnessRoot(workspace: Workspace): string {
  return join(workspace.root, WORKSPACE_DIR, HARNESS_DIR)
}

export interface DevPackage {
  // library.block
  readonly key: string
  readonly name: string
  readonly dir: string
  // The block's directory in the workspace.
  readonly blockDir: string
  readonly kind: string
  readonly envId: string
  // The block, as the fast build and test see it.
  readonly source: BlockVersion
  // The dev package's package.json.
  readonly manifest: Readonly<Record<string, unknown>>
  // Config files from the kind (Kind.dev), by path in the dev package.
  readonly files: Readonly<Record<string, string>>
  // Keys of the workspace blocks it links rather than installs.
  readonly linked: readonly string[]
}

export interface HarnessPlan {
  readonly root: string
  readonly packages: readonly DevPackage[]
  // The package that previews the blocks' stories, when any block's kind
  // keeps stories (U5).
  readonly preview?: PreviewPlan
  // Reported, never fatal to the harness, so the app keeps running while they
  // are fixed.
  readonly problems: readonly string[]
  // Pins a kind doesn't allow (K9): reported too, and the fast build and
  // test refuse to run while there are any, as ship would.
  readonly kindProblems: readonly string[]
  // What the app's package.json depends on: package name to link spec.
  readonly links: Readonly<Record<string, string>>
  readonly npmrc: string
  // The app's own packageManager, which the harness copies so pnpm runs at
  // the app's version here too, and the lockfile it writes is the same in
  // CI.
  readonly packageManager?: string
}

export interface PreviewPlan {
  readonly dir: string
  readonly envId: string
  // The tool, like "Storybook".
  readonly name: string
  readonly manifest: Readonly<Record<string, unknown>>
  readonly files: Readonly<Record<string, string>>
  // Keys of the blocks with at least one story.
  readonly blocks: readonly string[]
  // The blocks whose kind keeps stories but that have none yet, each with
  // where its first story would go, relative to the workspace root.
  readonly without: readonly { readonly key: string; readonly add: string }[]
}

export interface PlanHarnessOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly envs: readonly Env[]
  // Where pins on blocks the workspace doesn't have install from.
  readonly registry: Registry
}

// Works out the harness without writing anything. A pin on a workspace block
// is linked only when it is the version the isolated build would install:
// the block's base, or, for a new block, a first version. Any other pin
// installs from the registry, so it must be in the universe and published;
// one that isn't is left out and reported.
export async function planHarness(
  opts: PlanHarnessOptions,
): Promise<HarnessPlan> {
  const { workspace, universe, registry } = opts
  const { scope } = universe.config
  const root = harnessRoot(workspace)
  const problems: string[] = []
  const kindProblems: string[] = []

  // First every block's own manifest, kind, and env.
  const blocks = new Map<
    string,
    {
      readonly blockDir: string
      readonly manifest: ReturnType<typeof parseBlockManifest>
      readonly env: Env
      readonly kind: string
      readonly source: BlockVersion
    }
  >()
  for (const b of await listWorkspaceBlocks(workspace)) {
    const link = join(b.dir, 'node_modules')
    const stat = await lstat(link).catch(() => undefined)
    if (stat && !stat.isSymbolicLink()) {
      throw new AshError(
        `${link} is a directory, where the harness keeps a link. It usually means another package manager workspace lists ${BLOCKS_DIR}/; take ${BLOCKS_DIR}/ out of it, remove that directory, and rerun.`,
      )
    }
    try {
      const file = join(b.dir, 'package.json')
      const name = packageName(scope, b.library, b.block)
      const manifest = parseBlockManifest(await readJson(file), file, { name })
      const library = await findLibrary(universe, b.library)
      const env = findEnv(
        opts.envs,
        resolveEnv({
          block: manifest.ashlar.env,
          library: library.config.env,
          universe: universe.config.env,
        }),
      )
      const kind = manifest.ashlar.kind
      if (!findKind(env, kind).dev) {
        problems.push(`${b.key}: ${kind} blocks have no harness in ${env.id}`)
        continue
      }
      blocks.set(b.key, {
        blockDir: b.dir,
        manifest,
        env,
        kind,
        source: {
          library,
          block: b.block,
          version: manifest.version,
          dir: b.dir,
          manifest,
        },
      })
    } catch (error) {
      if (!(error instanceof AshError)) throw error
      problems.push(`${b.key}: ${error.message}`)
    }
  }

  const graph = await loadGraph(universe)
  const published = new Map<string, Promise<ReadonlySet<string>>>()
  const isPublished = async (name: string, version: string) => {
    if (!published.has(name)) {
      published.set(
        name,
        registry.info(name).then((info) => info.versions),
      )
    }
    return (await published.get(name)!).has(version)
  }

  const packages: DevPackage[] = []
  for (const [key, block] of blocks) {
    const { manifest, env, kind, blockDir, source } = block
    const dev = findKind(env, kind).dev!
    const dir = join(root, PACKAGES_DIR, key)
    const fields: Record<string, Record<string, string>> = {
      dependencies: {},
      peerDependencies: {},
      devDependencies: {},
    }
    const linked: string[] = []
    for (const pin of pinsOf(scope, manifest)) {
      const label = `${pin.name}@${pin.spec}`
      if (pin.key === undefined) {
        fields[pin.field]![pin.name] = pin.spec
        continue
      }
      const other = blocks.get(pin.key)
      const base = workspace.config.bases[pin.key]
      const isLinked =
        other !== undefined &&
        (base === undefined
          ? FIRST_VERSIONS.includes(pin.spec)
          : base === pin.spec)
      let pinnedKind: string
      if (isLinked) {
        // A link is installed, never a peer, so the block can import it.
        const field =
          pin.field === 'devDependencies' ? 'devDependencies' : 'dependencies'
        fields[field]![pin.name] = 'workspace:*'
        linked.push(pin.key)
        pinnedKind = other.kind
      } else {
        const version = graph.versions.get(label)
        if (!version) {
          problems.push(`${key} pins ${label}, which is not in the universe`)
          continue
        }
        if (!(await isPublished(pin.name, pin.spec))) {
          problems.push(
            `${key} pins ${label}, which ${registry.url} does not have yet, so the harness leaves it out until \`ash publish\``,
          )
          continue
        }
        fields[pin.field]![pin.name] = pin.spec
        pinnedKind = version.manifest.ashlar.kind
      }
      if (pin.field !== 'devDependencies') {
        const problem = kindPinProblem({
          key,
          env,
          kind,
          pin: label,
          pinnedKind,
        })
        if (problem) kindProblems.push(problem)
      }
    }
    const nonEmpty = (field: string) =>
      Object.keys(fields[field]!).length > 0
        ? { [field]: sorted(fields[field]!) }
        : {}
    packages.push({
      key,
      name: manifest.name,
      dir,
      blockDir,
      kind,
      envId: env.id,
      source,
      manifest: {
        name: manifest.name,
        version: manifest.version,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
        ...nonEmpty('dependencies'),
        ...nonEmpty('peerDependencies'),
        // The block's own, then the toolchain, which wins as it does in the
        // isolated build, then what its stories need, if it keeps any.
        devDependencies: {
          ...sorted(fields.devDependencies!),
          ...dev.toolchain,
          ...dev.stories?.toolchain,
        },
      },
      files: dev.files({ blockDir: relative(dir, blockDir) }),
      linked,
    })
  }

  const preview = await planPreview(packages, opts, problems)
  const packageManager = await appPackageManager(workspace)
  return {
    root,
    packages,
    ...(preview && { preview }),
    problems,
    kindProblems,
    links: Object.fromEntries(
      packages.map((p) => [p.name, `link:${relative(workspace.root, p.dir)}`]),
    ),
    npmrc: Object.entries(universe.config.registries)
      .map(([scope, url]) => `${scope}:registry=${url}\n`)
      .join(''),
    ...(packageManager && { packageManager }),
  }
}

async function appPackageManager(
  workspace: Workspace,
): Promise<string | undefined> {
  const raw = await readJson(join(workspace.root, 'package.json')).catch(
    () => undefined,
  )
  const value = isRecord(raw) ? raw.packageManager : undefined
  return typeof value === 'string' && value.startsWith('pnpm@')
    ? value
    : undefined
}

export interface WroteHarness {
  readonly installed: boolean
  // Whether the install changed the lockfile, which the workspace commits.
  readonly lockChanged: boolean
}

// Writes the harness, removes what a removed block left, links each block's
// node_modules to its dev package's, and installs when anything that decides
// the install changed, the committed lockfile included. Installs through
// pnpm, with no lifecycle scripts, as the isolated build does. Frozen (in CI,
// and always in a capsule), the install must match the lockfile exactly;
// otherwise it updates the lockfile to match the blocks.
export async function writeHarness(
  plan: HarnessPlan,
  opts: {
    readonly workspace: Workspace
    readonly exec: Exec
    readonly frozen?: boolean
  },
): Promise<WroteHarness> {
  const { workspace } = opts
  const { root } = plan
  await mkdir(join(root, PACKAGES_DIR), { recursive: true })
  await writeText(
    join(workspace.root, WORKSPACE_DIR, '.gitignore'),
    `${HARNESS_DIR}/*\n!${HARNESS_DIR}/${LOCKFILE}\n`,
  )
  await writeText(
    join(root, 'package.json'),
    json({
      private: true,
      ...(plan.packageManager && { packageManager: plan.packageManager }),
    }),
  )
  // The preview is a member only when there is one, so a workspace with no
  // stories gets the same harness as before.
  await writeText(
    join(root, 'pnpm-workspace.yaml'),
    `packages:\n  - ${PACKAGES_DIR}/*\n${plan.preview ? `  - ${PREVIEW_DIR}\n` : ''}nodeLinker: isolated\n`,
  )
  await writeText(join(root, '.npmrc'), plan.npmrc)

  const keep = new Set(plan.packages.map((p) => p.key))
  for (const entry of await readdir(join(root, PACKAGES_DIR))) {
    if (!keep.has(entry)) {
      await rm(join(root, PACKAGES_DIR, entry), {
        recursive: true,
        force: true,
      })
    }
  }
  for (const p of plan.packages) {
    await mkdir(p.dir, { recursive: true })
    const files: Record<string, string> = {
      'package.json': json(p.manifest),
      ...p.files,
    }
    // Generated files a kind no longer writes go; the install, the source
    // link, and the compiler's incremental state stay.
    await removeStale(
      p.dir,
      files,
      (name) =>
        name === 'node_modules' ||
        name === 'src' ||
        name.endsWith('.tsbuildinfo'),
    )
    for (const [path, text] of Object.entries(files)) {
      await writeText(join(p.dir, path), text)
    }
    await link(join(p.dir, 'src'), relative(p.dir, join(p.blockDir, 'src')))
    await link(
      join(p.blockDir, 'node_modules'),
      relative(p.blockDir, join(p.dir, 'node_modules')),
    )
  }

  const previewDir = join(root, PREVIEW_DIR)
  if (plan.preview) {
    const files: Record<string, string> = {
      'package.json': json(plan.preview.manifest),
      ...plan.preview.files,
    }
    await mkdir(previewDir, { recursive: true })
    await removeStale(previewDir, files, (name) => name === 'node_modules')
    for (const [path, text] of Object.entries(files)) {
      await writeText(join(previewDir, path), text)
    }
  } else {
    await rm(previewDir, { recursive: true, force: true })
  }

  const blocksRoot = join(workspace.root, BLOCKS_DIR)
  if (await exists(blocksRoot)) {
    await writeText(
      join(blocksRoot, '.gitignore'),
      'node_modules\ntsconfig.json\n',
    )
    // A solution file, so an editor opening a block file finds the project
    // with its kind's options.
    const projects = plan.packages.filter((p) => 'tsconfig.json' in p.files)
    await writeText(
      join(blocksRoot, 'tsconfig.json'),
      json({
        files: [],
        references: projects.map((p) => ({
          path: relative(blocksRoot, join(p.dir, 'tsconfig.json')),
        })),
      }),
    )
  }

  const hash = installHash(plan)
  const lockFile = join(root, LOCKFILE)
  const lockBefore = await readFile(lockFile, 'utf8').catch(() => undefined)
  const state = (lock: string | undefined) =>
    json({ format: FORMAT, hash, lock: lock === undefined ? null : sha(lock) })
  const stateFile = join(root, STATE_FILE)
  const current = await readFile(stateFile, 'utf8').catch(() => undefined)
  const installedBefore = await exists(join(root, 'node_modules'))
  if (
    plan.packages.length === 0 ||
    (current === state(lockBefore) && installedBefore)
  ) {
    return { installed: false, lockChanged: false }
  }
  if (opts.frozen && lockBefore === undefined) {
    throw new AshError(
      `${HARNESS_LOCKFILE} is missing, and a frozen install needs it. Run \`ash init\` in the workspace the blocks were made in, and commit ${HARNESS_LOCKFILE}.`,
    )
  }
  await rm(stateFile, { force: true })
  try {
    await run(
      opts.exec,
      'pnpm',
      [
        'install',
        '--ignore-scripts',
        '--config.confirm-modules-purge=false',
        opts.frozen ? '--frozen-lockfile' : '--no-frozen-lockfile',
        ...PNPM_SETTINGS,
      ],
      { cwd: root },
    )
  } catch (error) {
    if (!(error instanceof AshError) || !opts.frozen) throw error
    throw new AshError(
      `${error.message}\n${HARNESS_LOCKFILE} doesn't match the blocks. If their dependencies changed, run \`ash init\` and commit ${HARNESS_LOCKFILE}. If not, another ash or pnpm wrote it: use the versions the app pins.`,
    )
  }
  const lockAfter = await readFile(lockFile, 'utf8').catch(() => undefined)
  await writeText(stateFile, state(lockAfter))
  return { installed: true, lockChanged: lockAfter !== lockBefore }
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

// The prefix of every entry ash owns in an app's package.json.
const LINK_PREFIX = `link:${WORKSPACE_DIR}/${HARNESS_DIR}/${PACKAGES_DIR}/`

export interface AppLinks {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  // Names the app depends on some other way, left as they are.
  readonly kept: readonly string[]
}

// Whether the workspace root holds an app: a package.json of its own.
export async function hasApp(workspace: Workspace): Promise<boolean> {
  return exists(join(workspace.root, 'package.json'))
}

// Keeps the app's dependencies on the harness's dev packages in step with
// the workspace's blocks: adds a link for each block and removes those for
// blocks that are gone. Only entries valued link:.ashlar/harness/packages/
// are ash's; an entry of the same name with another value is the app's own
// and is left alone. Writes only when something changed, and never runs the
// app's install. Undefined when there is no app.
export async function linkApp(
  workspace: Workspace,
  links: Readonly<Record<string, string>>,
): Promise<AppLinks | undefined> {
  const file = join(workspace.root, 'package.json')
  if (!(await exists(file))) return undefined
  const raw = await readJson(file)
  if (!isRecord(raw)) throw new AshError(`${file}: expected a JSON object`)
  const { next, ...changes } = appLinkChanges(raw.dependencies, links)
  if (changes.added.length > 0 || changes.removed.length > 0) {
    await writeFile(file, json({ ...raw, dependencies: next }))
  }
  return changes
}

// What linkApp would change in the app's dependencies, without writing: the
// links added or updated, ash's links for blocks that are gone, and names the
// app depends on some other way. `next` is the dependencies after, sorted.
export function appLinkChanges(
  dependencies: unknown,
  links: Readonly<Record<string, string>>,
): AppLinks & { readonly next: Readonly<Record<string, unknown>> } {
  const current = isRecord(dependencies) ? dependencies : {}
  const ours = (spec: unknown) =>
    typeof spec === 'string' && spec.startsWith(LINK_PREFIX)
  const next: Record<string, unknown> = { ...current }
  const added: string[] = []
  const removed: string[] = []
  const kept: string[] = []
  for (const [name, spec] of Object.entries(current)) {
    if (ours(spec) && links[name] === undefined) {
      delete next[name]
      removed.push(name)
    }
  }
  for (const [name, spec] of Object.entries(links)) {
    const was = current[name]
    if (was === spec) continue
    if (was !== undefined && !ours(was)) {
      kept.push(name)
      continue
    }
    next[name] = spec
    added.push(name)
  }
  return {
    added,
    removed,
    kept,
    next: Object.fromEntries(
      Object.keys(next)
        .sort()
        .map((name) => [name, next[name]]),
    ),
  }
}

// Spec D2. An app that uses blocks of a kind with peers, like react-client,
// must declare those at a version the blocks were built for, or it ends up
// with two copies or the wrong one.
export async function appPeerProblems(
  workspace: Workspace,
  plan: HarnessPlan,
  envs: readonly Env[],
): Promise<string[]> {
  const file = join(workspace.root, 'package.json')
  if (!(await exists(file))) return []
  const raw = await readJson(file)
  if (!isRecord(raw)) return []
  const declared = {
    ...(isRecord(raw.devDependencies) ? raw.devDependencies : {}),
    ...(isRecord(raw.dependencies) ? raw.dependencies : {}),
  }
  const problems = new Set<string>()
  for (const p of plan.packages) {
    const peers = findKind(findEnv(envs, p.envId), p.kind).dev!.peers
    for (const [name, range] of Object.entries(peers)) {
      const app = declared[name]
      if (typeof app !== 'string' || validRange(app) === null) continue
      if (!intersects(app, range)) {
        problems.add(
          `the app depends on ${name} ${app}, but ${p.kind} blocks are built for ${name} ${range}; use a version both allow, so the app has one ${name}`,
        )
      }
    }
  }
  return [...problems]
}

export interface RefreshedHarness extends WroteHarness {
  readonly plan: HarnessPlan
  // Undefined when the workspace root holds no app.
  readonly app?: AppLinks
  readonly warnings: readonly string[]
}

// Spec W3. What `ash init` does at a workspace root: plans and writes the
// harness, installs it when needed, and links its dev packages into the app.
export async function refreshHarness(
  opts: PlanHarnessOptions & {
    readonly exec: Exec
    readonly frozen?: boolean
  },
): Promise<RefreshedHarness> {
  const plan = await planHarness(opts)
  const wrote = await writeHarness(plan, opts)
  const app = await linkApp(opts.workspace, plan.links)
  const warnings = await appPeerProblems(opts.workspace, plan, opts.envs)
  return { plan, ...wrote, ...(app && { app }), warnings }
}

export type StoriesMode =
  | {
      readonly type: 'serve'
      readonly port?: number
      readonly interactive: boolean
    }
  // `outDir` is absolute.
  | { readonly type: 'build'; readonly outDir: string }

export interface PreparedStories extends WroteHarness {
  readonly plan: HarnessPlan
  // What to run in the preview package; undefined when no block has stories.
  readonly run?: {
    readonly name: string
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
  }
}

// Spec U5, W3: what `ash stories` runs. Checks a build's output directory
// first, brings the harness up to date (never the app's entries), and says
// how to run the workspace's preview. Kind-rule problems are reported, not
// refused: looking at stories is not verifying them.
export async function prepareStories(
  opts: PlanHarnessOptions & {
    readonly exec: Exec
    readonly mode: StoriesMode
    readonly frozen?: boolean
  },
): Promise<PreparedStories> {
  const plan = await planHarness(opts)
  const { preview } = plan
  const env = preview ? findEnv(opts.envs, preview.envId).preview : undefined
  if (opts.mode.type === 'build') {
    await checkStoriesOutput(opts.mode.outDir, {
      ...opts,
      output: env?.output ?? [],
    })
  }
  const wrote = await writeHarness(plan, opts)
  if (!preview || !env || preview.blocks.length === 0) {
    return { plan, ...wrote }
  }
  const { command, args } =
    opts.mode.type === 'serve'
      ? env.serve({ port: opts.mode.port, interactive: opts.mode.interactive })
      : env.build({ outDir: opts.mode.outDir })
  return {
    plan,
    ...wrote,
    run: {
      name: env.name,
      command: command.includes('/') ? join(preview.dir, command) : command,
      args,
      cwd: preview.dir,
    },
  }
}

// A preview's build empties its output directory first, so the directory
// must hold nothing but an earlier build. Refuses the workspace, anything
// that contains it, and anything inside its blocks, its .ashlar/, or the
// universe.
export async function checkStoriesOutput(
  outDir: string,
  opts: {
    readonly workspace: Workspace
    readonly universe: Universe
    // Files every earlier build has at its top.
    readonly output: readonly string[]
  },
): Promise<void> {
  const dir = resolve(outDir)
  const within = (parent: string) =>
    dir === parent || dir.startsWith(`${parent}${sep}`)
  const holds = (child: string) => child.startsWith(`${dir}${sep}`)
  const { workspace, universe } = opts
  if (dir === workspace.root || holds(workspace.root)) {
    throw new AshError(
      `${dir} holds the workspace, and a build empties its output directory first. Pick a directory of its own, like ${join(workspace.root, 'storybook-static')}.`,
    )
  }
  for (const [place, path] of [
    ['the blocks', join(workspace.root, BLOCKS_DIR)],
    ["the workspace's .ashlar/", join(workspace.root, WORKSPACE_DIR)],
    ['the universe', universe.root],
  ] as const) {
    if (within(path) || holds(path)) {
      throw new AshError(
        `${dir} ${within(path) ? 'is in' : 'holds'} ${place}, and a build empties its output directory first. Pick a directory of its own.`,
      )
    }
  }
  const stat = await lstat(dir).catch(() => undefined)
  if (!stat) return
  if (!stat.isDirectory()) {
    throw new AshError(`${dir} is a file, not a directory`)
  }
  const entries = await readdir(dir)
  if (entries.length === 0) return
  if (opts.output.length > 0 && opts.output.every((f) => entries.includes(f))) {
    return
  }
  throw new AshError(
    `${dir} holds files that aren't an earlier build, and a build empties its output directory first. Pick a new or empty directory.`,
  )
}

export type HarnessEvent =
  | {
      readonly type: 'installed'
      readonly plan: HarnessPlan
      readonly lockChanged: boolean
    }
  | { readonly type: 'dev-start'; readonly package: DevPackage }
  | PipelineEvent

export interface RunHarnessOptions extends PlanHarnessOptions {
  readonly exec: Exec
  readonly frozen?: boolean
  readonly select?: readonly BlockRef[]
  readonly steps: 'build' | 'test'
  readonly onEvent: (event: HarnessEvent) => void
}

export interface HarnessRun {
  readonly plan: HarnessPlan
  // The blocks run, dependencies first.
  readonly ran: readonly DevPackage[]
  // One line per block that failed.
  readonly failures: readonly string[]
}

// Spec B1, W3: the fast build and test, in the harness. Brings the harness
// up to date first (never the app's entries; that is `ash init`), refuses
// to run while a block pins a kind its own kind doesn't allow (K9), then
// runs each chosen block's dev build or test in its dev package: the named
// blocks, every workspace block that links one of them, transitively, and
// with nothing named, every block. Dependencies go first, but nothing
// depends on another block's output, so a failure doesn't stop the rest.
export async function runHarness(opts: RunHarnessOptions): Promise<HarnessRun> {
  const chosen = selectBlocks(
    await listWorkspaceBlocks(opts.workspace),
    opts.select,
    `${opts.steps} works on the workspace's copy`,
  )
  const plan = await planHarness(opts)
  if (plan.kindProblems.length > 0) {
    throw new AshError(plan.kindProblems.join('\n'))
  }
  const { installed, lockChanged } = await writeHarness(plan, opts)
  if (installed) opts.onEvent({ type: 'installed', plan, lockChanged })

  // The chosen blocks and their dependents in the workspace.
  const wanted = new Set(chosen.map((b) => b.key))
  for (let grew = true; grew;) {
    grew = false
    for (const p of plan.packages) {
      if (!wanted.has(p.key) && p.linked.some((key) => wanted.has(key))) {
        wanted.add(p.key)
        grew = true
      }
    }
  }
  const ran = dependenciesFirst(plan.packages.filter((p) => wanted.has(p.key)))
  const failures: string[] = []
  for (const p of ran) {
    opts.onEvent({ type: 'dev-start', package: p })
    const dev = findKind(findEnv(opts.envs, p.envId), p.kind).dev!
    try {
      await runPipeline(
        opts.steps === 'test' ? dev.test : dev.build,
        {
          block: p.source,
          envId: p.envId,
          workDir: p.dir,
          registries: opts.universe.config.registries,
          exec: opts.exec,
        },
        opts.onEvent,
      )
    } catch (error) {
      if (!(error instanceof AshError)) throw error
      failures.push(error.message)
    }
  }
  return { plan, ran, failures }
}

// Dev packages ordered so each comes after the ones it links; by key
// otherwise. A cycle is left in key order: the fast run doesn't need it
// resolved, and ship refuses it.
function dependenciesFirst(packages: readonly DevPackage[]): DevPackage[] {
  const byKey = new Map(packages.map((p) => [p.key, p]))
  const done = new Set<string>()
  const order: DevPackage[] = []
  const visit = (p: DevPackage, path: Set<string>) => {
    if (done.has(p.key) || path.has(p.key)) return
    path.add(p.key)
    for (const key of [...p.linked].sort()) {
      const dep = byKey.get(key)
      if (dep) visit(dep, path)
    }
    done.add(p.key)
    order.push(p)
  }
  for (const p of [...packages].sort((a, b) => a.key.localeCompare(b.key))) {
    visit(p, new Set())
  }
  return order
}

// The workspace's preview file, which wraps every story: ash's convention,
// whatever the tool.
const PREVIEW_FILES = [
  'stories.preview.tsx',
  'stories.preview.ts',
  'stories.preview.jsx',
  'stories.preview.js',
]

// Spec U5, W3. One preview for the workspace, from one env: the env every
// block with stories shares, or else the universe's default when one of them
// uses it, or else the first by key. Blocks on another env are left out and
// reported, so one preview never mixes two envs' React (E7).
async function planPreview(
  packages: readonly DevPackage[],
  opts: PlanHarnessOptions,
  problems: string[],
): Promise<PreviewPlan | undefined> {
  const { workspace, universe } = opts
  const withStories = packages.filter(
    (p) =>
      findKind(findEnv(opts.envs, p.envId), p.kind).dev!.stories !== undefined,
  )
  if (withStories.length === 0) return undefined
  const envIds = [...new Set(withStories.map((p) => p.envId))]
  const envId =
    envIds.length === 1
      ? envIds[0]!
      : envIds.includes(universe.config.env)
        ? universe.config.env
        : withStories[0]!.envId
  const env = findEnv(opts.envs, envId)
  if (!env.preview) {
    problems.push(
      `${env.id} offers no way to preview stories, so the workspace has none`,
    )
    return undefined
  }
  const preview = env.preview
  const dir = join(harnessRoot(workspace), PREVIEW_DIR)
  const blocks: { key: string; dir: string; suffixes: readonly string[] }[] = []
  const without: { key: string; add: string }[] = []
  for (const p of withStories) {
    if (p.envId !== envId) {
      problems.push(
        `${p.key}: its stories are left out of the workspace's ${preview.name}, which runs on ${envId}`,
      )
      continue
    }
    const stories = findKind(env, p.kind).dev!.stories!
    const storyDir = join(p.blockDir, stories.dir)
    if ((await storyFiles(storyDir, stories.suffixes)).length === 0) {
      without.push({
        key: p.key,
        add: `${relative(workspace.root, storyDir)}${sep}<name>${stories.suffixes[0] ?? ''}`,
      })
      continue
    }
    blocks.push({
      key: p.key,
      dir: relative(dir, storyDir),
      suffixes: stories.suffixes,
    })
  }
  const found = async (names: readonly string[]) => {
    for (const name of names) {
      if (await exists(join(workspace.root, name))) {
        return relative(dir, join(workspace.root, name))
      }
    }
    return undefined
  }
  const appConfig = (await hasApp(workspace))
    ? await found(preview.appConfigs)
    : undefined
  const previewFile = await found(PREVIEW_FILES)
  return {
    dir,
    envId,
    name: preview.name,
    manifest: {
      private: true,
      type: 'module',
      devDependencies: preview.toolchain,
    },
    files: preview.files({
      blocks,
      reads: [
        relative(dir, harnessRoot(workspace)),
        relative(dir, join(workspace.root, BLOCKS_DIR)),
        relative(dir, workspace.root),
      ],
      ...(appConfig && { appConfig }),
      ...(previewFile && { previewFile }),
    }),
    blocks: blocks.map((b) => b.key),
    without,
  }
}

// A block's story files, by path in its story directory: those ending in one
// of the suffixes, outside dot paths and node_modules.
async function storyFiles(
  dir: string,
  suffixes: readonly string[],
): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true }).catch(() => [])
  return entries
    .filter(
      (path) =>
        suffixes.some((s) => path.endsWith(s)) &&
        !path
          .split(sep)
          .some((part) => part.startsWith('.') || part === 'node_modules'),
    )
    .sort()
}

// What decides the install: each dev package's manifest, the preview's, and
// the registries.
function installHash(plan: HarnessPlan): string {
  const inputs: unknown[] = plan.packages.map((p) => [p.key, p.manifest])
  if (plan.preview) inputs.push([PREVIEW_DIR, plan.preview.manifest])
  return createHash('sha256')
    .update(JSON.stringify([inputs, plan.npmrc, plan.packageManager ?? null]))
    .digest('hex')
}

// A symlink at `path` to `target`, replacing a link that was there. Anything
// else at `path` is someone's, so it is refused rather than removed.
async function link(path: string, target: string): Promise<void> {
  const stat = await lstat(path).catch(() => undefined)
  if (stat && !stat.isSymbolicLink()) {
    throw new AshError(
      `${path} is in the way of the harness's link; remove it and rerun`,
    )
  }
  if (stat) {
    if ((await readlink(path)) === target) return
    await rm(path)
  }
  await symlink(target, path)
}

async function writeText(path: string, text: string): Promise<void> {
  const current = await readFile(path, 'utf8').catch(() => undefined)
  if (current === text) return
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

// Removes the files under `dir` that `keep` doesn't name (by path relative
// to it), and directories left empty, sparing the top-level entries `spare`
// accepts.
async function removeStale(
  dir: string,
  keep: Readonly<Record<string, string>>,
  spare: (name: string) => boolean,
): Promise<void> {
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dir, rel), {
      withFileTypes: true,
    })) {
      const path = rel ? join(rel, entry.name) : entry.name
      if (!rel && spare(entry.name)) continue
      if (entry.isDirectory()) {
        await walk(path)
        if ((await readdir(join(dir, path))).length === 0) {
          await rm(join(dir, path), { recursive: true })
        }
      } else if (!(path in keep)) {
        await rm(join(dir, path), { force: true })
      }
    }
  }
  await walk('')
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function sorted(
  record: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]!]),
  )
}
