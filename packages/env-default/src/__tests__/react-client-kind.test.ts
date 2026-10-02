import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Exec } from '@ashlar/core'
import { describe, expect, it } from 'vitest'
import { ENV_DEFAULT_ID, envDefault, TOOLCHAIN } from '../index.ts'
import { buildAndTest, buildOnce } from '../test-build.ts'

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
