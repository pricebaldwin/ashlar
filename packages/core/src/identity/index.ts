// Block identity: @<universe-scope>/<library>.<block>@<semver>. Library and
// block names are [a-z0-9-], so the dot always splits library from block.
// Version arithmetic for major, minor, and patch bumps lands here with ship.
// Spec U3, S4.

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
