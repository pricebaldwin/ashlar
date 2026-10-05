// Block identity: @<universe-scope>/<library>.<block>@<semver>. Library and
// block names are [a-z0-9-], so the dot always splits library from block.
// Also how a block is written on the command line, and the version arithmetic
// for major, minor, and patch bumps. Spec U3, U8, S4.

import { inc, valid } from 'semver'
import { AshError } from '../errors.ts'

const NAME = /^[a-z0-9][a-z0-9-]*$/
const SCOPE = /^@[a-z0-9][a-z0-9._-]*$/

export function isValidName(name: string): boolean {
  return NAME.test(name)
}

export function isValidScope(scope: string): boolean {
  return SCOPE.test(scope)
}

// "acme" and "@acme" both mean the npm scope @acme.
export function normalizeScope(scope: string): string {
  const trimmed = scope.trim()
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`
}

export function packageName(
  scope: string,
  library: string,
  block: string,
): string {
  return `${scope}/${library}.${block}`
}

// Exact semver only: valid() also accepts "v1.0.0" and "1.0.0+build" and
// cleans them to "1.0.0", which is what npm would publish.
export function isExactVersion(version: string): boolean {
  return valid(version) === version
}

// How the workspace keys a block, and how the command line writes one.
export function blockKey(library: string, block: string): string {
  return `${library}.${block}`
}

export type BlockRef =
  | { readonly type: 'library'; readonly library: string }
  | {
      readonly type: 'block'
      readonly library: string
      readonly block: string
      readonly version?: string
    }

export function formatBlockRef(ref: BlockRef): string {
  if (ref.type === 'library') return ref.library
  const key = blockKey(ref.library, ref.block)
  return ref.version ? `${key}@${ref.version}` : key
}

// Spec U8. `library.block[@version]`, or the full package name when its scope
// is this universe's. A bare `library` means every block in it. In a
// workspace with a default library (W2), `.block[@version]` is a block in it.
export function parseBlockRef(
  text: string,
  scope: string,
  defaultLibrary?: string,
): BlockRef {
  const input = text.trim()
  const bad = (why: string) => new AshError(`"${input}": ${why}`)
  let rest = input
  if (input.startsWith('.')) {
    if (defaultLibrary === undefined) {
      throw bad(
        `a leading dot means a block in the workspace's default library, and there is none here. Set one with \`ash init --library <library>\`, or write the block as library${input}.`,
      )
    }
    rest = `${defaultLibrary}${input}`
  } else if (input.startsWith('@')) {
    const slash = input.indexOf('/')
    const given = slash === -1 ? input : input.slice(0, slash)
    if (given !== scope) {
      throw bad(
        `it is in scope ${given}, but this universe's scope is ${scope}`,
      )
    }
    rest = input.slice(slash + 1)
    if (!rest.split('@')[0]!.includes('.')) {
      throw bad(`a full name is ${scope}/<library>.<block>`)
    }
  } else if (input.includes('/')) {
    throw bad(`write a block as library.block, like ${input.replace('/', '.')}`)
  }

  const at = rest.indexOf('@')
  const name = at === -1 ? rest : rest.slice(0, at)
  const version = at === -1 ? undefined : rest.slice(at + 1)
  const dot = name.indexOf('.')
  const library = dot === -1 ? name : name.slice(0, dot)
  const block = dot === -1 ? undefined : name.slice(dot + 1)
  if (!isValidName(library) || (block !== undefined && !isValidName(block))) {
    throw bad(
      'library and block names use lowercase letters, digits, and dashes, joined by one dot',
    )
  }
  if (version !== undefined && !isExactVersion(version)) {
    throw bad('versions are exact, like 1.0.0')
  }
  if (block === undefined) {
    if (version !== undefined) {
      throw bad('a library has no version; name a block as library.block@1.0.0')
    }
    return { type: 'library', library }
  }
  return version === undefined
    ? { type: 'block', library, block }
    : { type: 'block', library, block, version }
}

export type Bump = 'major' | 'minor' | 'patch'

// Spec S4: a new block has no base, so its first version is a bump from here.
export const FIRST_BASE = '0.0.0'

export function bumpVersion(base: string, bump: Bump): string {
  const next = inc(base, bump)
  if (!next) throw new AshError(`cannot bump ${base}: not a version`)
  return next
}
