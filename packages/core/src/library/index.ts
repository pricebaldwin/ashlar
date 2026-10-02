// Libraries: named slices of the universe, one directory each with an
// ashlar.library.json that may override the env. Owns the version directory
// layout (<library>/<block>/<version>/, immutable once shipped) and reading a
// block's manifest. Scratch lives beside the libraries and is never listed.
// Spec L1-L4, U3, U4, U6.

import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, isRecord, readJson, writeJson } from '../files.ts'
import { commitPaths, unstagePaths } from '../git/index.ts'
import { isExactVersion, isValidName, packageName } from '../identity/index.ts'
import {
  pushUniverse,
  type SyncEvent,
  syncUniverse,
  type Universe,
} from '../universe/index.ts'

export * from './block-files.ts'

export const LIBRARY_FILE = 'ashlar.library.json'

export interface LibraryConfig {
  readonly env?: string
}

export interface Library {
  readonly name: string
  readonly dir: string
  readonly config: LibraryConfig
}

export interface BlockSettings {
  readonly kind: string
  // Overrides the library's env for new versions (spec E2).
  readonly env?: string
  // The env this version resolved to when it was shipped (spec E3).
  readonly builtWith?: string
}

export interface BlockManifest {
  readonly name: string
  readonly version: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly ashlar: BlockSettings
  readonly [key: string]: unknown
}

export interface BlockVersion {
  readonly library: Library
  readonly block: string
  readonly version: string
  readonly dir: string
  readonly manifest: BlockManifest
}

export function versionLabel(v: BlockVersion): string {
  return `${v.manifest.name}@${v.version}`
}

// Every dependency a block declares, in all three fields the build installs,
// as [name, spec] pairs.
export function declaredDeps(manifest: BlockManifest): [string, string][] {
  return [
    ...Object.entries(manifest.dependencies ?? {}),
    ...Object.entries(manifest.peerDependencies ?? {}),
    ...Object.entries(manifest.devDependencies ?? {}),
  ]
}

export function parseLibraryConfig(
  raw: unknown,
  source: string,
): LibraryConfig {
  if (!isRecord(raw)) throw new AshError(`${source}: expected a JSON object`)
  const { env } = raw
  if (env === undefined) return {}
  if (typeof env !== 'string' || env === '') {
    throw new AshError(`${source}: "env" must name an env`)
  }
  return { env }
}

export async function listLibraries(universe: Universe): Promise<Library[]> {
  const libraries: Library[] = []
  for (const name of await subdirectories(universe.root)) {
    // _scratch and dot directories never match a valid name.
    if (!isValidName(name)) continue
    const dir = join(universe.root, name)
    const file = join(dir, LIBRARY_FILE)
    if (!(await exists(file))) continue
    libraries.push({
      name,
      dir,
      config: parseLibraryConfig(await readJson(file), file),
    })
  }
  return libraries
}

export async function findLibrary(
  universe: Universe,
  name: string,
): Promise<Library> {
  const library = (await listLibraries(universe)).find((l) => l.name === name)
  if (!library) {
    throw new AshError(
      `no library named "${name}" in the universe at ${universe.root}`,
    )
  }
  return library
}

export interface CreateLibraryOptions {
  readonly universe: Universe
  readonly name: string
  readonly env?: string
  readonly exec: Exec
  readonly onEvent?: (event: SyncEvent) => void
}

// Adds the library and commits it, in step with the universe's upstream
// (spec V8): pulls first, so a library someone else just pushed is seen, and
// pushes after.
export async function createLibrary(
  opts: CreateLibraryOptions,
): Promise<Library> {
  const { name, exec } = opts
  if (!isValidName(name)) {
    throw new AshError(
      `"${name}" is not a valid library name. Use lowercase letters, digits, and dashes.`,
    )
  }
  const { universe, upstream } = await syncUniverse(opts.universe, {
    exec,
    paths: [name],
    onEvent: opts.onEvent,
  })
  const dir = join(universe.root, name)
  if (await exists(dir)) {
    throw new AshError(
      `${name} already exists in the universe at ${universe.root}`,
    )
  }
  const config: LibraryConfig = opts.env ? { env: opts.env } : {}
  await mkdir(dir)
  let commit: string
  try {
    await writeJson(join(dir, LIBRARY_FILE), config)
    commit = await commitPaths(exec, universe.root, `Add library ${name}`, [
      name,
    ])
  } catch (error) {
    // Leave nothing behind, in the index either, so fixing the cause (often
    // git identity) and rerunning works.
    await rm(dir, { recursive: true, force: true })
    await unstagePaths(exec, universe.root, [name])
    throw error
  }
  try {
    await pushUniverse(universe, { exec, upstream, onEvent: opts.onEvent })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AshError(
      `created library ${name} as commit ${commit.slice(0, 7)}, but ${reason}\nBring the universe at ${universe.root} up to date (git pull --rebase, then git push).`,
      { cause: error },
    )
  }
  return { name, dir, config }
}

// Every version directory in the given libraries, read and checked against
// where it sits: the package name must match its library and block, and the
// version must match its directory.
export async function listVersions(
  universe: Universe,
  libraries: readonly Library[],
): Promise<BlockVersion[]> {
  const versions: BlockVersion[] = []
  for (const library of libraries) {
    for (const block of await subdirectories(library.dir)) {
      const blockDir = join(library.dir, block)
      if (!isValidName(block)) {
        throw new AshError(
          `${blockDir}: block directories are named with lowercase letters, digits, and dashes`,
        )
      }
      for (const version of await subdirectories(blockDir)) {
        const dir = join(blockDir, version)
        // Cleaned versions like "v1.0.0" would publish as "1.0.0", so the
        // registry would never seem to have them.
        if (!isExactVersion(version)) {
          throw new AshError(
            `${dir}: version directories are named by exact semver, like 1.0.0 (no leading v, no build metadata)`,
          )
        }
        const file = join(dir, 'package.json')
        if (!(await exists(file)))
          throw new AshError(`${dir} has no package.json`)
        const manifest = parseBlockManifest(await readJson(file), file, {
          name: packageName(universe.config.scope, library.name, block),
          version,
        })
        versions.push({ library, block, version, dir, manifest })
      }
    }
  }
  return versions
}

export function parseBlockManifest(
  raw: unknown,
  source: string,
  // A version directory's manifest must match where it sits. A workspace
  // block's version is not checked: ship assigns it.
  expected: { readonly name: string; readonly version?: string },
): BlockManifest {
  const bad = (why: string) => new AshError(`${source}: ${why}`)
  if (!isRecord(raw)) throw bad('expected a JSON object')
  if (raw.name !== expected.name) {
    throw bad(`"name" must be "${expected.name}" to match where it sits`)
  }
  if (expected.version !== undefined && raw.version !== expected.version) {
    throw bad(`"version" must be "${expected.version}" to match its directory`)
  }
  if (raw.scripts !== undefined) {
    throw bad(
      '"scripts" is not allowed: the env builds blocks, and a block\'s own lifecycle scripts never run',
    )
  }
  for (const field of INSTALL_FIELDS) {
    if (raw[field] !== undefined) {
      throw bad(
        `"${field}" is not allowed: the env decides how a block installs`,
      )
    }
  }
  const scope = expected.name.split('/')[0]
  for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
    const deps = raw[field]
    if (deps === undefined) continue
    if (!isStringRecord(deps)) {
      throw bad(`"${field}" must map package names to version strings`)
    }
    // Spec D3. A range would also hide the dependency from publish ordering.
    for (const [name, spec] of Object.entries(deps as Record<string, string>)) {
      if (name.startsWith(`${scope}/`) && !isExactVersion(spec)) {
        throw bad(
          `"${field}": ${name} is a block in this universe, so it pins an exact version, not "${spec}"`,
        )
      }
    }
  }
  const { ashlar } = raw
  if (
    !isRecord(ashlar) ||
    typeof ashlar.kind !== 'string' ||
    ashlar.kind === ''
  ) {
    throw bad('"ashlar.kind" must name the block\'s kind, like "node"')
  }
  for (const field of ['env', 'builtWith']) {
    if (ashlar[field] !== undefined && typeof ashlar[field] !== 'string') {
      throw bad(`"ashlar.${field}" must name an env`)
    }
  }
  return raw as unknown as BlockManifest
}

// The env's install spreads a block's manifest into package.json, and pnpm
// acts on these: overrides, or which pnpm or Node runs the install. A block
// that set them would choose its own toolchain (spec E1, B2).
const INSTALL_FIELDS = [
  'pnpm',
  'resolutions',
  'overrides',
  'packageManager',
  'devEngines',
]

function isStringRecord(value: unknown): boolean {
  return (
    isRecord(value) && Object.values(value).every((v) => typeof v === 'string')
  )
}

async function subdirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
}
