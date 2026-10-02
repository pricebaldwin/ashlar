// @ashlar/env-default: the env every new universe gets. An env supplies its
// toolchain at exact versions, the templates for `ash create`, and its kinds,
// each a set of task pipelines. The kinds so far are `node`, `shared`, and
// `react-client`; `react-server` follows. Spec section 8, E1, K3, B1.

import type { Env } from '@ashlar/core'
import { nodeKind } from './node-kind.ts'
import { reactClientKind } from './react-client-kind.ts'
import { sharedKind } from './shared-kind.ts'

// Must match this package's package.json version; a test checks it.
export const ENV_DEFAULT_ID = '@ashlar/env-default@0.1.0'

// Kinds join 0.1.0 without a new version only while every existing kind's
// toolchain, tasks, and output stay as they are (spec E8).
export const envDefault: Env = {
  id: ENV_DEFAULT_ID,
  kinds: {
    node: nodeKind,
    shared: sharedKind,
    'react-client': reactClientKind,
  },
}

export { NODE_TOOLCHAIN } from './node-kind.ts'
export { TOOLCHAIN } from './toolchain.ts'
