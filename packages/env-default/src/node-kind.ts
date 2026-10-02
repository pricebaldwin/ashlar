// The node kind: runs on Node 24, with Node's types (spec section 8).

import { toolchain } from './toolchain.ts'
import { COMPILER_OPTIONS, tsKind } from './ts-kind.ts'

export const NODE_TOOLCHAIN = toolchain(
  'typescript',
  '@types/node',
  'vitest',
  'vite',
)

export const nodeKind = tsKind({
  name: 'node',
  description: 'Code that runs on Node 24',
  toolchain: NODE_TOOLCHAIN,
  compilerOptions: { ...COMPILER_OPTIONS, types: ['node'] },
  testSuffixes: ['.test.ts'],
  testConfig: {
    'vitest.config.mjs': `export default {
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
}
`,
  },
  mayPin: ['node', 'shared'],
  template: ({ name }) => ({
    'src/index.ts': `// ${name}

export function hello(who: string): string {
  return \`Hello, \${who}\`
}
`,
    'src/__tests__/index.test.ts': `import { expect, it } from 'vitest'
import { hello } from '../index.ts'

it('greets', () => {
  expect(hello('world')).toBe('Hello, world')
})
`,
  }),
})
