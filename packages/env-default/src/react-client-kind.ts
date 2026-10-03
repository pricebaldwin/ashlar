// The react-client kind: React components for the browser (spec section 8).
// tsc builds it, not a bundler: per-file ESM and .d.ts, JSX compiled to
// react/jsx-runtime, and a leading "use client" kept as written. Components
// carry no CSS files (Tailwind classes, inline styles, or CSS-in-JS), since
// tsc would not copy them; checkImports fails the build instead. React is a
// peer, so an app has one copy (D2), at the range every react-client block
// on this env shares (E7). Storybook is not a kind's step: the env's preview
// (preview.ts) runs it for a workspace (U5). The template's story sits in
// stories/, which the build never compiles and the package never ships.

import { TOOLCHAIN, toolchain } from './toolchain.ts'
import { COMPILER_OPTIONS, tsKind } from './ts-kind.ts'

export const reactClientKind = tsKind({
  name: 'react-client',
  description: 'React components for the browser',
  toolchain: toolchain(
    'typescript',
    'vitest',
    'vite',
    'react',
    'react-dom',
    '@types/react',
    '@types/react-dom',
    'jsdom',
    '@testing-library/react',
    '@testing-library/dom',
  ),
  compilerOptions: {
    ...COMPILER_OPTIONS,
    lib: ['ES2022', 'DOM'],
    types: [],
    jsx: 'react-jsx',
    // TypeScript 6's default, stated: an undeclared CSS import fails here.
    noUncheckedSideEffectImports: true,
  },
  testSuffixes: ['.test.ts', '.test.tsx'],
  testConfig: {
    'vitest.config.mjs': `export default {
  oxc: { jsx: { runtime: 'automatic', importSource: 'react' } },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.mjs'],
  },
}
`,
    // Testing Library sets these up itself only when vitest's globals are
    // on, and they are off.
    'vitest.setup.mjs': `import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => {
  cleanup()
})
`,
  },
  peers: {
    react: `^${TOOLCHAIN.react}`,
    'react-dom': `^${TOOLCHAIN['react-dom']}`,
  },
  checkImports: true,
  // Never Node code in the browser: shared code, or other components.
  mayPin: ['react-client', 'shared'],
  // Stories need their types, and storybook/test for spies.
  stories: {
    suffixes: ['.stories.tsx', '.stories.ts'],
    toolchain: toolchain('storybook', '@storybook/react-vite'),
  },
  template: ({ name }) => ({
    'src/index.ts': `// ${name}

export { Greeting } from './greeting.tsx'
export type { GreetingProps } from './greeting.tsx'
`,
    'src/greeting.tsx': `export interface GreetingProps {
  readonly who: string
}

export function Greeting({ who }: GreetingProps) {
  return <p>Hello, {who}</p>
}
`,
    'src/__tests__/greeting.test.tsx': `import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { Greeting } from '../greeting.tsx'

it('greets', () => {
  render(<Greeting who="world" />)
  expect(screen.getByText('Hello, world')).toBeTruthy()
})
`,
    // One story per state the component supports. The title comes from the
    // block, so it is left out.
    'stories/greeting.stories.tsx': `import type { Meta, StoryObj } from '@storybook/react-vite'
import { Greeting } from '../src/index.ts'

const meta = {
  component: Greeting,
  args: { who: 'world' },
} satisfies Meta<typeof Greeting>

export default meta

type Story = StoryObj<typeof meta>

export const World: Story = {}

export const Everyone: Story = {
  args: { who: 'everyone' },
}
`,
  }),
})
