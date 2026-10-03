// The workspace harness: what lets an app at the workspace root, the editor,
// and the fast build and test use workspace blocks as source, in place. It is
// a pnpm workspace in .ashlar/harness/ with one dev package per block, named
// as the block, whose src/ links to the block's own and which installs the
// block's dependencies and its kind's toolchain. Each block's node_modules
// links to its dev package's, so the block's own imports resolve from where
// its files really are, and the app's package.json links each dev package by
// name. All of it is generated and gitignored; the block's link never ships,
// since block files leave out node_modules (S6). Spec W3, B1.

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
import { join, relative } from 'node:path'
import { intersects, validRange } from 'semver'
import { kindPinProblem } from '../deps/index.ts'
import { type Env, findEnv, findKind, resolveEnv } from '../env/index.ts'
import { AshError } from '../errors.ts'
import { type Exec, run } from '../exec/index.ts'
import { exists, isRecord, readJson } from '../files.ts'
import { loadGraph, pinsOf } from '../graph/index.ts'
import { bumpVersion, FIRST_BASE, packageName } from '../identity/index.ts'
import { findLibrary, parseBlockManifest } from '../library/index.ts'
import type { Registry } from '../publish/index.ts'
import type { Universe } from '../universe/index.ts'
import {
  BLOCKS_DIR,
  listWorkspaceBlocks,
  WORKSPACE_DIR,
  type Workspace,
} from '../workspace/index.ts'

export const HARNESS_DIR = 'harness'
const PACKAGES_DIR = 'packages'
const STATE_FILE = 'state.json'
// Raised when the layout changes, so an older harness is rewritten and
// installed again.
const FORMAT = 1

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
  // Reported, never fatal, so the app keeps running while they are fixed.
  readonly problems: readonly string[]
  // What the app's package.json depends on: package name to link spec.
  readonly links: Readonly<Record<string, string>>
  readonly npmrc: string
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

  // First every block's own manifest, kind, and env.
  const blocks = new Map<
    string,
    {
      readonly blockDir: string
      readonly manifest: ReturnType<typeof parseBlockManifest>
      readonly env: Env
      readonly kind: string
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
      blocks.set(b.key, { blockDir: b.dir, manifest, env, kind })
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
    const { manifest, env, kind, blockDir } = block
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
        if (problem) problems.push(problem)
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
      manifest: {
        name: manifest.name,
        version: manifest.version,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
        ...nonEmpty('dependencies'),
        ...nonEmpty('peerDependencies'),
        // The block's own, then the toolchain, which wins as it does in the
        // isolated build.
        devDependencies: {
          ...sorted(fields.devDependencies!),
          ...dev.toolchain,
        },
      },
      files: dev.files({ blockDir: relative(dir, blockDir) }),
      linked,
    })
  }

  return {
    root,
    packages,
    problems,
    links: Object.fromEntries(
      packages.map((p) => [p.name, `link:${relative(workspace.root, p.dir)}`]),
    ),
    npmrc: Object.entries(universe.config.registries)
      .map(([scope, url]) => `${scope}:registry=${url}\n`)
      .join(''),
  }
}

// Writes the harness, removes what a removed block left, links each block's
// node_modules to its dev package's, and installs when anything that decides
// the install changed. Installs through the pnpm on PATH, with no lifecycle
// scripts, as the isolated build does.
export async function writeHarness(
  plan: HarnessPlan,
  opts: { readonly workspace: Workspace; readonly exec: Exec },
): Promise<{ readonly installed: boolean }> {
  const { workspace } = opts
  const { root } = plan
  await mkdir(join(root, PACKAGES_DIR), { recursive: true })
  await writeText(
    join(workspace.root, WORKSPACE_DIR, '.gitignore'),
    `${HARNESS_DIR}/\n`,
  )
  await writeText(join(root, 'package.json'), json({ private: true }))
  await writeText(
    join(root, 'pnpm-workspace.yaml'),
    `packages:\n  - ${PACKAGES_DIR}/*\nnodeLinker: isolated\n`,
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
    // Generated files a kind no longer writes go; the install and the
    // compiler's incremental state stay.
    for (const entry of await readdir(p.dir)) {
      if (
        !(entry in files) &&
        entry !== 'node_modules' &&
        entry !== 'src' &&
        !entry.endsWith('.tsbuildinfo')
      ) {
        await rm(join(p.dir, entry), { recursive: true, force: true })
      }
    }
    for (const [path, text] of Object.entries(files)) {
      await writeText(join(p.dir, path), text)
    }
    await link(join(p.dir, 'src'), relative(p.dir, join(p.blockDir, 'src')))
    await link(
      join(p.blockDir, 'node_modules'),
      relative(p.blockDir, join(p.dir, 'node_modules')),
    )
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

  const state = json({ format: FORMAT, hash: installHash(plan) })
  const stateFile = join(root, STATE_FILE)
  const current = await readFile(stateFile, 'utf8').catch(() => undefined)
  const installedBefore = await exists(join(root, 'node_modules'))
  if (plan.packages.length === 0 || (current === state && installedBefore)) {
    return { installed: false }
  }
  await rm(stateFile, { force: true })
  await run(
    opts.exec,
    'pnpm',
    ['install', '--ignore-scripts', '--config.confirm-modules-purge=false'],
    { cwd: root },
  )
  await writeText(stateFile, state)
  return { installed: true }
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
  const current = isRecord(raw.dependencies) ? raw.dependencies : {}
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
  if (added.length > 0 || removed.length > 0) {
    const dependencies = Object.fromEntries(
      Object.keys(next)
        .sort()
        .map((name) => [name, next[name]]),
    )
    await writeFile(file, json({ ...raw, dependencies }))
  }
  return { added, removed, kept }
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

export interface RefreshedHarness {
  readonly plan: HarnessPlan
  readonly installed: boolean
  // Undefined when the workspace root holds no app.
  readonly app?: AppLinks
  readonly warnings: readonly string[]
}

// Spec W3. What `ash init` does at a workspace root: plans and writes the
// harness, installs it when needed, and links its dev packages into the app.
export async function refreshHarness(
  opts: PlanHarnessOptions & { readonly exec: Exec },
): Promise<RefreshedHarness> {
  const plan = await planHarness(opts)
  const { installed } = await writeHarness(plan, opts)
  const app = await linkApp(opts.workspace, plan.links)
  const warnings = await appPeerProblems(opts.workspace, plan, opts.envs)
  return { plan, installed, ...(app && { app }), warnings }
}

// What decides the install: each dev package's manifest, and the registries.
function installHash(plan: HarnessPlan): string {
  const inputs = plan.packages.map((p) => [p.key, p.manifest])
  return createHash('sha256')
    .update(JSON.stringify([inputs, plan.npmrc]))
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
  if (current !== text) await writeFile(path, text)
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
