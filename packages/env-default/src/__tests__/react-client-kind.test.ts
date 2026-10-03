import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Exec } from '@ashlar/core'
import { describe, expect, it } from 'vitest'
import { ENV_DEFAULT_ID, envDefault, TOOLCHAIN } from '../index.ts'
import { buildAndTest, buildOnce, recordWrites } from '../test-build.ts'

const reactClient = envDefault.kinds['react-client']!

// A React install is larger than the other kinds'.
const INSTALL_TIMEOUT = 300_000

describe('react-client kind', () => {
  it(
    'builds and tests the block its template writes',
    async () => {
      const files = reactClient.template({
        library: 'smoke',
        block: 'hello',
        name: '@test/smoke.hello',
      })
      const { run, workDir } = await buildOnce('react-client', files, {
        tasks: buildAndTest('react-client'),
      })
      await run

      const dist = (path: string) =>
        readFile(join(workDir, 'dist', path), 'utf8')
      expect(await dist('greeting.js')).toMatch(
        /from ["']react\/jsx-runtime["']/,
      )
      expect(await dist('index.js')).toMatch(/from ["']\.\/greeting\.js["']/)
      await access(join(workDir, 'dist', 'greeting.d.ts'))
      await access(join(workDir, 'dist', 'index.d.ts'))
      // The template's story is source only: never compiled, never shipped.
      expect(files['stories/greeting.stories.tsx']).toBeDefined()
      expect(await readdir(join(workDir, 'dist'), { recursive: true })).toEqual(
        expect.not.arrayContaining([expect.stringMatching(/stories/)]),
      )

      const manifest = JSON.parse(
        await readFile(join(workDir, 'package.json'), 'utf8'),
      )
      expect(manifest).toMatchObject({
        peerDependencies: {
          react: `^${TOOLCHAIN.react}`,
          'react-dom': `^${TOOLCHAIN['react-dom']}`,
        },
        exports: {
          '.': { types: './dist/index.d.ts', default: './dist/index.js' },
        },
        ashlar: { kind: 'react-client', builtWith: ENV_DEFAULT_ID },
      })
      expect(manifest.devDependencies).toBeUndefined()

      // What a consumer gets: the published output, rendered with React.
      const modules = join(workDir, 'node_modules')
      const { Greeting } = await import(join(workDir, 'dist', 'index.js'))
      const { createElement } = await import(join(modules, 'react', 'index.js'))
      const { renderToStaticMarkup } = await import(
        join(modules, 'react-dom', 'server.node.js')
      )
      expect(
        renderToStaticMarkup(createElement(Greeting, { who: 'world' })),
      ).toBe('<p>Hello, world</p>')
    },
    INSTALL_TIMEOUT,
  )

  it(
    'cleans up between tests, and fails the test step with what vitest said',
    async () => {
      const greeting = {
        'src/index.ts': "export { Greeting } from './greeting.tsx'\n",
        'src/greeting.tsx':
          'export const Greeting = ({ who }: { who: string }) => <p>Hello, {who}</p>\n',
      }
      // The second render finds two matches unless the first was cleaned up.
      const twice = `import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { Greeting } from '../greeting.tsx'
it('greets', () => {
  render(<Greeting who="world" />)
  expect(screen.getByText('Hello, world').tagName).toBe('P')
})
it('greets again', () => {
  render(<Greeting who="world" />)
  expect(document.querySelectorAll('p')).toHaveLength(1)
})
`
      const passing = await buildOnce(
        'react-client',
        { ...greeting, 'src/__tests__/greeting.test.tsx': twice },
        { tasks: buildAndTest('react-client') },
      )
      await passing.run

      const failing = await buildOnce(
        'react-client',
        {
          ...greeting,
          'src/__tests__/greeting.test.tsx': `import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { Greeting } from '../greeting.tsx'
it('greets', () => {
  const { container } = render(<Greeting who="world" />)
  expect(container.textContent).toBe('Hi, world')
})
`,
        },
        { tasks: buildAndTest('react-client') },
      )
      await expect(failing.run).rejects.toThrow(
        /test failed:[\s\S]*expected 'Hello, world' to be 'Hi, world'/,
      )
    },
    INSTALL_TIMEOUT,
  )

  it(
    'keeps a leading "use client"',
    async () => {
      const { run, workDir } = await buildOnce('react-client', {
        'src/index.ts': "export { Counter } from './counter.tsx'\n",
        'src/counter.tsx':
          "// A counter.\n'use client'\nimport { useState } from 'react'\nexport function Counter() {\n  const [n, setN] = useState(0)\n  return <button onClick={() => setN(n + 1)}>{n}</button>\n}\n",
      })
      await run
      const js = await readFile(join(workDir, 'dist', 'counter.js'), 'utf8')
      expect(js).toMatch(/^\/\/ A counter\.\n["']use client["'];?\n/)
    },
    INSTALL_TIMEOUT,
  )

  it(
    'fails a CSS import, declared or not',
    async () => {
      const css = {
        'src/index.ts': "import './greeting.css'\nexport {}\n",
        'src/greeting.css': 'p { color: red; }\n',
      }
      const undeclared = await buildOnce('react-client', css)
      await expect(undeclared.run).rejects.toThrow(
        /compile failed:[\s\S]*TS2882/,
      )
      const declared = await buildOnce('react-client', {
        ...css,
        'src/css.d.ts': "declare module '*.css' {}\n",
      })
      await expect(declared.run).rejects.toThrow(
        "a react-client block can't import ./greeting.css: only TypeScript is built",
      )
    },
    INSTALL_TIMEOUT,
  )

  it.each([
    ['dependencies', { react: '19.0.0' }, 'react'],
    [
      'peerDependencies',
      { react: '^18.0.0', 'react-dom': '^18.0.0' },
      'react and react-dom',
    ],
    ['devDependencies', { 'react-dom': '19.3.0' }, 'react-dom'],
  ])(
    'refuses react in %s before installing anything',
    async (field, deps, named) => {
      const calls: string[] = []
      const exec: Exec = async (command) => {
        calls.push(command)
        return { code: 0, stdout: '', stderr: '' }
      }
      const { run } = await buildOnce(
        'react-client',
        { 'src/index.ts': 'export {}\n' },
        { manifest: { [field]: deps }, exec },
      )
      await expect(run).rejects.toThrow(
        `a react-client block gets react and react-dom from its env; remove ${named} from its package.json`,
      )
      expect(calls).toEqual([])
    },
  )

  it('fails a block with no tests, naming both suffixes', async () => {
    const exec: Exec = async () => ({ code: 0, stdout: '', stderr: '' })
    const { run } = await buildOnce(
      'react-client',
      { 'src/index.ts': 'export {}\n' },
      { tasks: reactClient.test, exec },
    )
    await expect(run).rejects.toThrow(
      'a react-client block needs at least one test, named src/**/*.test.ts or src/**/*.test.tsx',
    )
  })
})

// Versions recorded against env-default 0.1.0 must rebuild the same, so every
// file react-client's tasks write stays byte for byte as it is (spec E3, E8).
describe('what the react-client kind writes', () => {
  it('writes the same files at every step', async () => {
    const result = await recordWrites(
      'react-client',
      {
        'src/index.ts': 'export {}\n',
        'src/__tests__/index.test.tsx': '// a test\n',
      },
      {
        dependencies: { 'left-pad': '1.3.0' },
        peerDependencies: { zod: '^4.0.0' },
      },
    )
    expect(result).toMatchInlineSnapshot(`
      {
        "calls": [
          "pnpm install --ignore-scripts --ignore-workspace --prefer-offline --no-frozen-lockfile",
          "node_modules/.bin/tsc -p tsconfig.json",
          "node_modules/.bin/vitest run --config vitest.config.mjs",
        ],
        "files": {
          "compile .npmrc": "@test:registry=http://registry.invalid/
      ",
          "compile tsconfig.json": "{
        "compilerOptions": {
          "target": "ES2022",
          "module": "NodeNext",
          "moduleResolution": "NodeNext",
          "rootDir": "src",
          "outDir": "dist",
          "declaration": true,
          "strict": true,
          "skipLibCheck": true,
          "verbatimModuleSyntax": true,
          "rewriteRelativeImportExtensions": true,
          "lib": [
            "ES2022",
            "DOM"
          ],
          "types": [],
          "jsx": "react-jsx",
          "noUncheckedSideEffectImports": true
        },
        "include": [
          "src"
        ],
        "exclude": [
          "src/**/__tests__",
          "src/**/*.test.ts",
          "src/**/*.test.tsx"
        ]
      }
      ",
          "install .npmrc": "@test:registry=http://registry.invalid/
      ",
          "install package.json": "{
        "name": "@test/smoke.hello",
        "version": "0.0.1",
        "dependencies": {
          "left-pad": "1.3.0"
        },
        "peerDependencies": {
          "zod": "^4.0.0"
        },
        "ashlar": {
          "kind": "react-client"
        },
        "type": "module",
        "devDependencies": {
          "typescript": "7.0.2",
          "vitest": "5.0.3",
          "vite": "8.3.1",
          "react": "19.3.0",
          "react-dom": "19.3.0",
          "@types/react": "19.3.0",
          "@types/react-dom": "19.3.0",
          "jsdom": "30.1.1",
          "@testing-library/react": "16.3.3",
          "@testing-library/dom": "10.4.2"
        }
      }
      ",
          "published package.json": "{
        "name": "@test/smoke.hello",
        "version": "0.0.1",
        "dependencies": {
          "left-pad": "1.3.0"
        },
        "peerDependencies": {
          "zod": "^4.0.0",
          "react": "^19.3.0",
          "react-dom": "^19.3.0"
        },
        "ashlar": {
          "kind": "react-client",
          "builtWith": "@ashlar/env-default@0.1.0"
        },
        "type": "module",
        "main": "./dist/index.js",
        "types": "./dist/index.d.ts",
        "exports": {
          ".": {
            "types": "./dist/index.d.ts",
            "default": "./dist/index.js"
          }
        },
        "files": [
          "dist"
        ]
      }
      ",
          "test .npmrc": "@test:registry=http://registry.invalid/
      ",
          "test tsconfig.json": "{
        "compilerOptions": {
          "target": "ES2022",
          "module": "NodeNext",
          "moduleResolution": "NodeNext",
          "rootDir": "src",
          "outDir": "dist",
          "declaration": true,
          "strict": true,
          "skipLibCheck": true,
          "verbatimModuleSyntax": true,
          "rewriteRelativeImportExtensions": true,
          "lib": [
            "ES2022",
            "DOM"
          ],
          "types": [],
          "jsx": "react-jsx",
          "noUncheckedSideEffectImports": true
        },
        "include": [
          "src"
        ],
        "exclude": [
          "src/**/__tests__",
          "src/**/*.test.ts",
          "src/**/*.test.tsx"
        ]
      }
      ",
          "test vitest.config.mjs": "export default {
        oxc: { jsx: { runtime: 'automatic', importSource: 'react' } },
        test: {
          include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
          environment: 'jsdom',
          setupFiles: ['./vitest.setup.mjs'],
        },
      }
      ",
          "test vitest.setup.mjs": "import { cleanup } from '@testing-library/react'
      import { afterEach } from 'vitest'

      globalThis.IS_REACT_ACT_ENVIRONMENT = true
      afterEach(() => {
        cleanup()
      })
      ",
        },
        "listing": [
          ".npmrc",
          "package.json",
          "src",
          "tsconfig.json",
          "vitest.config.mjs",
          "vitest.setup.mjs",
        ],
      }
    `)
  })
})
