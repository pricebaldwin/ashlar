// The shared kind: plain TypeScript that runs anywhere, so node and
// react-client blocks can both import it (spec section 8). It compiles
// against the language alone, with no Node and no DOM types: `process`,
// `fs`, `document`, and also `console`, timers, and `URL` fail the compile.
// That holds only as far as its dependencies' types allow; one that
// references Node's types brings them back (open question 13).

import { nodeKind } from './node-kind.ts'
import { toolchain } from './toolchain.ts'
import { COMPILER_OPTIONS, tsKind } from './ts-kind.ts'

export const sharedKind = tsKind({
  name: 'shared',
  description: 'Code that runs anywhere, so any other kind can use it',
  toolchain: toolchain('typescript', 'vitest', 'vite'),
  compilerOptions: { ...COMPILER_OPTIONS, lib: ['ES2022'], types: [] },
  testSuffixes: ['.test.ts'],
  testConfig: {
    'vitest.config.mjs': `export default {
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
}
`,
  },
  checkImports: true,
  // Shared code runs anywhere only if what it pins does too.
  mayPin: ['shared'],
  // The same starting point as node: one function and its test.
  template: nodeKind.template,
})
