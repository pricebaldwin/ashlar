// An app's capsule (spec A1-A5): a temp copy of the app at the workspace
// root and its blocks, the files git would check out, installed frozen from
// the committed lockfiles, where the app's own scripts run. A local build
// and CI's run the same way from the same files, so they make the same
// thing. Uncommitted files are included, and reported, so a build can be
// checked before committing; on a clean tree it is what CI checks out.
// Reads the universe without pulling and writes nothing outside the capsule.

import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { AshError } from '../errors.ts'
import { type Exec, run } from '../exec/index.ts'
import { exists, isRecord, isWithin, readJson } from '../files.ts'
import {
  appLinkChanges,
  HARNESS_LOCKFILE,
  type HarnessPlan,
  hasApp,
  type PlanHarnessOptions,
  planHarness,
  writeHarness,
} from '../harness/index.ts'
import { isBlockFile, listBlockFiles } from '../library/index.ts'
import { conflictsLeft } from '../merge/index.ts'
import type { Universe } from '../universe/index.ts'
import {
  BLOCKS_DIR,
  listWorkspaceBlocks,
  resolveWorkspace,
  WORKSPACE_DIR,
  type Workspace,
} from '../workspace/index.ts'

// Marks a directory as a capsule, so --out may reuse it.
export const CAPSULE_FILE = `${WORKSPACE_DIR}/capsule.json`
const APP_LOCKFILE = 'pnpm-lock.yaml'
// What the harness writes into blocks/ itself, for the editor and git.
const GENERATED = new Set([
  `${BLOCKS_DIR}/.gitignore`,
  `${BLOCKS_DIR}/tsconfig.json`,
])

export interface AppFiles {
  // What the capsule gets, from the workspace root, sorted.
  readonly files: readonly string[]
  // Files that differ from the last commit, deleted ones included: in this
  // capsule, but not in CI's checkout until they are committed.
  readonly uncommitted: readonly string[]
  // Block files git ignores, so neither this capsule nor CI has them.
  readonly leftOut: readonly string[]
}

// The app's files as git would check them out, plus untracked files git
// doesn't ignore, as they are on disk. Paths come from the workspace root,
// which may be below the repo's.
export async function listAppFiles(
  workspace: Workspace,
  exec: Exec,
): Promise<AppFiles> {
  const root = await realpath(workspace.root)
  const top = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd: root,
  })
  if (top.code !== 0) {
    throw new AshError(
      `${root} is not in a git repo. ash builds the app from the files git would check out, so make the workspace a git repo first.`,
    )
  }
  await refuseOuterProject(root, await realpath(top.stdout.trim()))

  const git = async (args: readonly string[]) =>
    (await run(exec, 'git', args, { cwd: root })).stdout
      .split('\0')
      .filter(Boolean)
  const tracked: string[] = []
  for (const entry of await git(['ls-files', '-z', '--stage'])) {
    const path = entry.slice(entry.indexOf('\t') + 1)
    if (entry.startsWith('160000 ')) {
      throw new AshError(
        `${path} is a git submodule. A capsule copies the app's own files, and CI's checkout has no submodule contents without more setup, so ash doesn't build an app with one.`,
      )
    }
    tracked.push(path)
  }
  const untracked = await git([
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
  ])
  const nested = untracked.find((path) => path.endsWith('/'))
  if (nested) {
    throw new AshError(
      `${nested} is a git repo inside the app. Commit its files into the app, ignore it, or move it out.`,
    )
  }
  const head = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: root,
  })
  const changed =
    head.code === 0
      ? await git(['diff', '--name-only', '-z', '--relative', 'HEAD'])
      : tracked

  const blocks = await listWorkspaceBlocks({ ...workspace, root })
  const blockOf = (path: string) =>
    blocks.find((b) => isWithin(join(root, path), b.dir))
  const files = new Set<string>()
  for (const path of [...tracked, ...untracked]) {
    if (path.split('/').includes('node_modules')) continue
    if (GENERATED.has(path) || path === CAPSULE_FILE) continue
    const block = blockOf(path)
    if (block && !isBlockFile(relative(block.dir, join(root, path)))) continue
    // A tracked file deleted from disk is not there to copy.
    const stat = await lstat(join(root, path)).catch(() => undefined)
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      const target = resolve(
        dirname(join(root, path)),
        await readlink(join(root, path)),
      )
      if (!isWithin(target, root)) {
        throw new AshError(
          `${path} is a link to ${target}, outside the app, and CI's checkout wouldn't have what it points to.`,
        )
      }
    }
    files.add(path)
  }

  const leftOut: string[] = []
  for (const b of blocks) {
    for (const file of await listBlockFiles(b.dir)) {
      const path = relative(root, join(b.dir, file)).split(sep).join('/')
      if (!files.has(path)) leftOut.push(path)
    }
  }
  return {
    files: [...files].sort(),
    uncommitted: [
      ...new Set([...changed, ...untracked.filter((p) => files.has(p))]),
    ].sort(),
    leftOut: leftOut.sort(),
  }
}

// A pnpm workspace or lockfile between the app and its repo's root makes
// pnpm install the app as part of a bigger project in CI, but not in the
// capsule, which holds the app alone.
async function refuseOuterProject(root: string, top: string): Promise<void> {
  for (let dir = root; dir !== top && dirname(dir) !== dir;) {
    dir = dirname(dir)
    for (const name of ['pnpm-workspace.yaml', APP_LOCKFILE]) {
      if (await exists(join(dir, name))) {
        throw new AshError(
          `${join(dir, name)} makes the app part of a bigger pnpm project. A capsule holds the app alone, so it must be a pnpm project of its own, with its own ${APP_LOCKFILE}.`,
        )
      }
    }
  }
}

export interface PrepareCapsuleOptions extends PlanHarnessOptions {
  readonly exec: Exec
  // The app's scripts to run, in order, like ['build'].
  readonly scripts: readonly string[]
  // Where to make the capsule and keep it. Without it, a temp directory,
  // removed after.
  readonly out?: string
}

export interface Capsule {
  readonly root: string
  // Made at --out, so it stays.
  readonly kept: boolean
  readonly files: AppFiles
  readonly plan: HarnessPlan
  // What to run in it, one per script, in order.
  readonly runs: readonly {
    readonly script: string
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
  }[]
}

// Everything that can refuse a capsule without making one, so a build fails
// in seconds rather than after its blocks are built: the app and its
// scripts, the app's files and both lockfiles, merges left unresolved, and
// where the capsule would go.
export async function checkCapsule(
  opts: PrepareCapsuleOptions,
): Promise<AppFiles> {
  const { workspace, universe } = opts
  if (!(await hasApp(workspace))) {
    throw new AshError(
      `${workspace.root} has no app: there is no package.json at the workspace root.`,
    )
  }
  const scripts = await appScripts(workspace)
  const missing = opts.scripts.filter((s) => !scripts.includes(s))
  if (missing.length > 0) {
    throw new AshError(
      `The app's package.json has no ${missing.map((s) => `"${s}"`).join(' or ')} script.`,
    )
  }
  const files = await listAppFiles(workspace, opts.exec)
  if (!files.files.includes(APP_LOCKFILE)) {
    throw new AshError(
      `The app has no ${APP_LOCKFILE}, or git ignores it. Run pnpm install, and commit ${APP_LOCKFILE}.`,
    )
  }
  const blocks = await listWorkspaceBlocks(workspace)
  if (blocks.length > 0 && !files.files.includes(HARNESS_LOCKFILE)) {
    throw new AshError(
      `${HARNESS_LOCKFILE} is missing, or git ignores it. Run \`ash init\`, and commit ${HARNESS_LOCKFILE}.`,
    )
  }
  for (const b of blocks) {
    const merging = workspace.config.merging[b.key]
    if (!merging) continue
    const left = await conflictsLeft(b.dir, { key: b.key, ...merging })
    if (left.length > 0) {
      throw new AshError(
        `${b.key} still has conflicts from merging onto ${merging.onto}, in ${left.join(', ')}. Resolve them, then build.`,
      )
    }
  }
  if (opts.out !== undefined) {
    await checkCapsuleOutput(opts.out, { workspace, universe })
  }
  return files
}

// The scripts the app at the workspace root defines, by name.
export async function appScripts(
  workspace: Workspace,
): Promise<readonly string[]> {
  const manifest = await readJson(join(workspace.root, 'package.json'))
  const scripts =
    isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : {}
  return Object.keys(scripts).filter((s) => typeof scripts[s] === 'string')
}

// Makes the capsule: checks it, unless `checked` is what checkCapsule just
// returned, copies the app's files in, and installs the harness and then
// the app, both frozen. The app's install runs the builds its own pnpm
// config allows; the harness's runs none.
export async function prepareCapsule(
  opts: PrepareCapsuleOptions,
  checked?: AppFiles,
): Promise<Capsule> {
  const files = checked ?? (await checkCapsule(opts))
  const root =
    opts.out === undefined
      ? await realpath(await mkdtemp(join(tmpdir(), 'ashlar-app-')))
      : await emptied(resolve(opts.out))
  try {
    return await fill(root, files, opts)
  } catch (error) {
    await removeCapsule({ root, kept: opts.out !== undefined })
    throw error
  }
}

async function fill(
  root: string,
  files: AppFiles,
  opts: PrepareCapsuleOptions,
): Promise<Capsule> {
  const { workspace, universe, exec } = opts
  const source = await realpath(workspace.root)
  for (const path of files.files) {
    const from = join(source, path)
    const to = join(root, path)
    await mkdir(dirname(to), { recursive: true })
    if ((await lstat(from)).isSymbolicLink()) {
      await symlink(await readlink(from), to)
    } else {
      await copyFile(from, to)
    }
  }
  await writeFile(
    join(root, CAPSULE_FILE),
    `${JSON.stringify({ workspace: workspace.root }, null, 2)}\n`,
  )

  const capsule = await resolveWorkspace({ cwd: root, universe })
  const plan = await planHarness({ ...opts, workspace: capsule })
  const problems = [...plan.kindProblems, ...plan.problems]
  if (problems.length > 0) {
    throw new AshError(
      `The blocks can't all be installed as they are:\n${problems.map((p) => `- ${p}`).join('\n')}`,
    )
  }
  const app = await readJson(join(root, 'package.json'))
  const drift = appLinkChanges(
    isRecord(app) ? app.dependencies : undefined,
    plan.links,
  )
  if (drift.added.length > 0 || drift.removed.length > 0) {
    throw new AshError(
      `The app's package.json doesn't link the blocks as \`ash init\` would (${[...drift.added, ...drift.removed].join(', ')}). Run \`ash init\`, then pnpm install, and commit package.json and ${APP_LOCKFILE}.`,
    )
  }
  await writeHarness(plan, { workspace: capsule, exec, frozen: true })
  await run(exec, 'pnpm', ['install', '--frozen-lockfile'], { cwd: root })
  return {
    root,
    kept: opts.out !== undefined,
    files,
    plan,
    runs: opts.scripts.map((script) => ({
      script,
      command: 'pnpm',
      args: ['run', script],
      cwd: root,
    })),
  }
}

// Removes a capsule made in a temp directory; one made at --out stays.
export async function removeCapsule(capsule: {
  readonly root: string
  readonly kept: boolean
}): Promise<void> {
  if (!capsule.kept) await rm(capsule.root, { recursive: true, force: true })
}

// Where --out may put a capsule: a new or empty directory, or an earlier
// capsule, which is emptied first. Never the workspace, inside it, or a
// directory holding it, nor anything in or holding the universe, and never
// under a pnpm workspace, which would take the capsule's install over.
export async function checkCapsuleOutput(
  out: string,
  opts: { readonly workspace: Workspace; readonly universe: Universe },
): Promise<void> {
  const dir = resolve(out)
  const workspace = resolve(opts.workspace.root)
  const universe = resolve(opts.universe.root)
  const refuse = (place: string) =>
    new AshError(
      `${dir} ${place}, and a capsule there is emptied first. Pick a directory outside the workspace and the universe.`,
    )
  if (isWithin(dir, workspace)) throw refuse('is in the workspace')
  if (isWithin(workspace, dir)) throw refuse('holds the workspace')
  if (isWithin(dir, universe)) throw refuse('is in the universe')
  if (isWithin(universe, dir)) throw refuse('holds the universe')
  for (let up = dirname(dir); ; up = dirname(up)) {
    if (await exists(join(up, 'pnpm-workspace.yaml'))) {
      throw new AshError(
        `${dir} is inside the pnpm workspace at ${up}, which would take the capsule's install over. Pick a directory outside it.`,
      )
    }
    if (dirname(up) === up) break
  }
  const stat = await lstat(dir).catch(() => undefined)
  if (!stat) return
  if (!stat.isDirectory()) {
    throw new AshError(`${dir} is a file, not a directory`)
  }
  if ((await readdir(dir)).length === 0) return
  if (await exists(join(dir, CAPSULE_FILE))) return
  throw new AshError(
    `${dir} holds files that aren't an earlier capsule, and a capsule there is emptied first. Pick a new or empty directory.`,
  )
}

async function emptied(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  for (const entry of await readdir(dir)) {
    await rm(join(dir, entry), { recursive: true, force: true })
  }
  return realpath(dir)
}
