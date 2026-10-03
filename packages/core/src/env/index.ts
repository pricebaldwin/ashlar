// Envs and kinds. An env is versioned and offers kinds; a kind's lifecycle
// steps are lists of tasks, and it supplies the template `ash create` writes.
// The universe names a default env, a library can override it, and a block
// can override its library. Core never imports an env: the CLI passes in the
// envs it knows. Spec E1-E8, K1-K3, B3.

import { AshError } from '../errors.ts'
import type { BlockVersion, LibraryConfig } from '../library/index.ts'
import type { Task } from '../pipeline/index.ts'
import type { UniverseConfig } from '../universe/index.ts'

export interface TemplateContext {
  readonly library: string
  readonly block: string
  // The block's package name, like "@acme/ui.button".
  readonly name: string
}

export interface Kind {
  // One line on what a block of this kind is for, shown where `ash create`
  // offers the kind, so nobody has to remember an env's kinds.
  readonly description: string
  readonly build: readonly Task[]
  // Runs after build, in the same isolated directory, before a version ships
  // (spec B3). Publish runs build only.
  readonly test: readonly Task[]
  // The kinds of block this kind may pin, so code for one runtime never
  // reaches another (open question 13). Undefined means any. A policy for new
  // versions, not build output: no recorded version builds differently.
  readonly mayPin?: readonly string[]
  // The source files `ash create` writes for a new block, by path relative to
  // the block. Core writes the block's package.json itself.
  template(ctx: TemplateContext): Readonly<Record<string, string>>
  // How a block of this kind is worked on in a workspace harness (W3).
  // Undefined when the kind offers no fast build or test.
  readonly dev?: KindDev
}

export interface DevContext {
  // The block's directory relative to its dev package's, like
  // "../../../../blocks/game/rules".
  readonly blockDir: string
}

// Spec W3, B1. What the harness gives a block of a kind: the tools installed
// beside it, the config files written for it, and the fast build and test,
// which run with its dev package as the work dir. None of it is build output,
// so a kind can gain it within an env version (E8).
export interface KindDev {
  // Exact versions, installed as devDependencies: the same tools the
  // isolated build installs.
  readonly toolchain: Readonly<Record<string, string>>
  // What the env provides to every block of the kind, which a block may not
  // declare itself (D2), like react for react-client.
  readonly peers: Readonly<Record<string, string>>
  // Config files for the dev package, by path relative to it.
  files(ctx: DevContext): Readonly<Record<string, string>>
  readonly build: readonly Task[]
  readonly test: readonly Task[]
}

export interface Env {
  // Name and exact version, like "@ashlar/env-default@0.1.0".
  readonly id: string
  readonly kinds: Readonly<Record<string, Kind>>
}

// Spec E2: block, then library, then universe.
export function resolveEnv(levels: {
  readonly block?: string
  readonly library?: string
  readonly universe: string
}): string {
  return levels.block ?? levels.library ?? levels.universe
}

// Spec E2 for a block that does not exist yet, so has no override of its
// own: its library's env, or with no library named, the universe's.
export function newBlockEnv(
  envs: readonly Env[],
  universe: UniverseConfig,
  library?: LibraryConfig,
): Env {
  return findEnv(
    envs,
    resolveEnv({ library: library?.env, universe: universe.env }),
  )
}

// Spec E3: a shipped version builds with the env it recorded. A version
// written before it recorded one resolves the way a new version would.
export function envForVersion(
  v: BlockVersion,
  universe: UniverseConfig,
): string {
  return (
    v.manifest.ashlar.builtWith ??
    resolveEnv({
      block: v.manifest.ashlar.env,
      library: v.library.config.env,
      universe: universe.env,
    })
  )
}

export function findEnv(envs: readonly Env[], id: string): Env {
  const env = envs.find((e) => e.id === id)
  if (!env) {
    const known = envs.map((e) => e.id).join(', ') || 'none'
    throw new AshError(`env ${id} is not available. This ash knows: ${known}.`)
  }
  return env
}

export function findKind(env: Env, kind: string): Kind {
  const found = env.kinds[kind]
  if (!found) {
    const known = Object.keys(env.kinds).join(', ')
    throw new AshError(`env ${env.id} has no kind "${kind}". It has: ${known}.`)
  }
  return found
}
