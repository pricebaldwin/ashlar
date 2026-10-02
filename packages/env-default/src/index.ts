// @ashlar/env-default: the env every new universe gets. TypeScript, Vite,
// Vitest, Oxlint, Storybook. An env supplies its toolchain at exact
// versions, the templates for `ash create`, and its kinds, each a set of
// task pipelines. Only the `node` kind exists so far; `shared`,
// `react-client`, and `react-server` follow. Spec section 8, E1, K3, U5, B1.

import type { Env } from '@ashlar/core'
import { nodeKind } from './node-kind.ts'

// Must match this package's package.json version; a test checks it.
export const ENV_DEFAULT_ID = '@ashlar/env-default@0.1.0'

export const envDefault: Env = {
  id: ENV_DEFAULT_ID,
  kinds: { node: nodeKind },
}

export { NODE_TOOLCHAIN } from './node-kind.ts'
export { TOOLCHAIN } from './toolchain.ts'
