// Exact toolchain versions (spec E1). One table for the whole env, so two
// kinds never disagree on a version (E7), and each kind installs only the
// names it needs. The isolated build installs them next to the block's own
// dependencies, so a version rebuilt later gets the same tools, and nothing
// comes from this repo's own node_modules. Changing a version an existing
// kind installs means a new env version (E8).
export const TOOLCHAIN = {
  typescript: '6.0.3',
  '@types/node': '24.19.0',
  vitest: '4.1.11',
  // vitest takes vite 6 to 8 and would otherwise get the newest. Node does
  // not install it, so its vite floats until the next env version.
  vite: '8.3.1',
  react: '19.3.0',
  'react-dom': '19.3.0',
  // React ships no types of its own.
  '@types/react': '19.3.0',
  '@types/react-dom': '19.3.0',
  // What vitest 4 is built against. jsdom 28 and later break its Blob
  // handling, which only vitest 5 fixes.
  jsdom: '27.4.0',
  '@testing-library/react': '16.3.3',
  '@testing-library/dom': '10.4.2',
} as const

export type ToolName = keyof typeof TOOLCHAIN

// A kind's toolchain: the named entries of TOOLCHAIN, in the order given,
// which is the order they land in the install's devDependencies.
export function toolchain<const N extends ToolName>(
  ...names: N[]
): { readonly [K in N]: (typeof TOOLCHAIN)[K] } {
  return Object.fromEntries(names.map((n) => [n, TOOLCHAIN[n]])) as {
    readonly [K in N]: (typeof TOOLCHAIN)[K]
  }
}
