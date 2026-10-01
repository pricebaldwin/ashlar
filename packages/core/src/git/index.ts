// Git plumbing for the universe: creating or cloning the repo, the identity
// commits are made with, writing one commit per change, and keeping in step
// with an upstream. Git is the only storage (spec section 9, V8).

import { run, type Exec } from '../exec/index.ts'

export interface GitIdentity {
  readonly name: string
  readonly email: string
}

// Git otherwise guesses an identity like "you <you@host.local>" when none is
// configured, and the universe would keep commits from nobody.
const CONFIG_ONLY = ['-c', 'user.useConfigOnly=true']

export async function initRepo(exec: Exec, dir: string): Promise<void> {
  await run(exec, 'git', ['init', '--quiet', '--initial-branch=main'], {
    cwd: dir,
  })
}

export async function cloneRepo(
  exec: Exec,
  url: string,
  dir: string,
  cwd: string,
): Promise<void> {
  await run(exec, 'git', ['clone', '--quiet', url, dir], { cwd })
}

// The identity git would commit with in `cwd`, from config or the GIT_*
// environment variables, or undefined when git would have to guess.
export async function readGitIdentity(
  exec: Exec,
  cwd: string,
): Promise<GitIdentity | undefined> {
  const result = await exec(
    'git',
    [...CONFIG_ONLY, 'var', 'GIT_COMMITTER_IDENT'],
    { cwd },
  )
  const match = /^(.*) <(.*)> \d+ [+-]\d{4}$/.exec(result.stdout.trim())
  if (result.code !== 0 || !match) return undefined
  return { name: match[1]!, email: match[2]! }
}

// Sets the identity on one repo only, never in the user's global git config.
export async function setRepoIdentity(
  exec: Exec,
  dir: string,
  identity: GitIdentity,
): Promise<void> {
  await run(exec, 'git', ['config', 'user.name', identity.name], { cwd: dir })
  await run(exec, 'git', ['config', 'user.email', identity.email], { cwd: dir })
}

// Commits only the given paths, so unrelated changes in the universe stay out
// of the commit. Returns the new commit's hash.
export async function commitPaths(
  exec: Exec,
  dir: string,
  message: string,
  paths: readonly string[],
): Promise<string> {
  await run(exec, 'git', ['add', '--', ...paths], { cwd: dir })
  await run(
    exec,
    'git',
    [...CONFIG_ONLY, 'commit', '--quiet', '-m', message, '--', ...paths],
    { cwd: dir },
  )
  const head = await run(exec, 'git', ['rev-parse', 'HEAD'], { cwd: dir })
  return head.stdout.trim()
}

// Takes paths back out of the index, for cleaning up after a failed commit:
// `git add` has already staged them, and a removed file would otherwise stay
// staged as added.
export async function unstagePaths(
  exec: Exec,
  dir: string,
  paths: readonly string[],
): Promise<void> {
  await run(exec, 'git', ['reset', '--quiet', '--', ...paths], { cwd: dir })
}

// Tracked files under the given paths with changes, staged or not. Untracked
// files don't count: git would not push them.
export async function trackedChanges(
  exec: Exec,
  dir: string,
  paths: readonly string[],
): Promise<string[]> {
  const result = await run(
    exec,
    'git',
    ['status', '--porcelain', '--untracked-files=no', '--', ...paths],
    { cwd: dir },
  )
  return result.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.slice(3))
}

export interface Upstream {
  readonly remote: string
  // The branch on the remote, like "main".
  readonly branch: string
  // How git writes it, like "origin/main".
  readonly display: string
}

// The remote branch the current branch tracks, or undefined for a detached
// HEAD, a branch with no upstream, or one that tracks a local branch.
export async function upstreamOf(
  exec: Exec,
  dir: string,
): Promise<Upstream | undefined> {
  const head = await exec(
    'git',
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    {
      cwd: dir,
    },
  )
  if (head.code !== 0) return undefined
  const branch = head.stdout.trim()
  const config = async (key: string) => {
    const result = await exec('git', ['config', `branch.${branch}.${key}`], {
      cwd: dir,
    })
    return result.code === 0 ? result.stdout.trim() : undefined
  }
  const remote = await config('remote')
  const merge = await config('merge')
  if (!remote || !merge || remote === '.') return undefined
  const name = merge.replace(/^refs\/heads\//, '')
  return { remote, branch: name, display: `${remote}/${name}` }
}

export async function fetchRemote(
  exec: Exec,
  dir: string,
  remote: string,
): Promise<void> {
  await run(exec, 'git', ['fetch', '--quiet', remote], { cwd: dir })
}

// Commits on the current branch that its upstream lacks, and the reverse.
export async function aheadBehind(
  exec: Exec,
  dir: string,
): Promise<{ readonly ahead: number; readonly behind: number }> {
  const result = await run(
    exec,
    'git',
    ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'],
    { cwd: dir },
  )
  const [ahead, behind] = result.stdout.trim().split(/\s+/).map(Number)
  return { ahead: ahead ?? 0, behind: behind ?? 0 }
}

export async function fastForward(exec: Exec, dir: string): Promise<void> {
  await run(exec, 'git', ['merge', '--ff-only', '--quiet', '@{upstream}'], {
    cwd: dir,
  })
}

export async function pushUpstream(
  exec: Exec,
  dir: string,
  upstream: Upstream,
): Promise<void> {
  await run(
    exec,
    'git',
    ['push', '--quiet', upstream.remote, `HEAD:refs/heads/${upstream.branch}`],
    { cwd: dir },
  )
}
