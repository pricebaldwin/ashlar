// Exact toolchain versions (spec E1). One table for the whole env, so two
// kinds never disagree on a version (E7), and each kind installs only the
// names it needs. The isolated build installs them next to the block's own
// dependencies, so a version rebuilt later gets the same tools, and nothing
// comes from this repo's own node_modules. Changing a version an existing
// kind installs means a new env version (E8). Pin releases at least a day
// old: pnpm's minimum release age lets an exact pin through in the install.
export const TOOLCHAIN = {
  typescript: '7.0.2',
  '@types/node': '24.19.0',
  vitest: '5.0.3',
  // vitest takes vite 6 to 8 and would otherwise get the newest.
  vite: '8.3.1',
  react: '19.3.0',
  'react-dom': '19.3.0',
  // React ships no types of its own.
  '@types/react': '19.3.0',
  '@types/react-dom': '19.3.0',
  // What vitest 5 is built against.
  jsdom: '30.1.1',
  '@testing-library/react': '16.3.3',
  '@testing-library/dom': '10.4.2',
  // Previews only (U5): no kind's build installs these, so moving them is
  // not a new env version, as long as the React they render with stays the
  // kinds'.
  storybook: '10.6.1',
  '@storybook/react-vite': '10.6.1',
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
