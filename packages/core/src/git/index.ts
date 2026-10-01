// Git plumbing for the universe: creating or cloning the repo, the identity
// commits are made with, and writing one commit per change. Git is the only
// storage (spec section 9).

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
// of the commit.
export async function commitPaths(
  exec: Exec,
  dir: string,
  message: string,
  paths: readonly string[],
): Promise<void> {
  await run(exec, 'git', ['add', '--', ...paths], { cwd: dir })
  await run(
    exec,
    'git',
    [...CONFIG_ONLY, 'commit', '--quiet', '-m', message, '--', ...paths],
    { cwd: dir },
  )
}
