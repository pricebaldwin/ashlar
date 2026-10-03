import { describe, expect, it } from 'vitest'
import { envDefault } from '../index.ts'
import { recordWrites } from '../test-build.ts'

// The harness must develop a block with what its isolated build uses, or the
// fast build and test pass what ship then fails (spec W3, B1).
describe.each(Object.keys(envDefault.kinds))(
  'the %s kind in a harness',
  (kind) => {
    const { dev } = envDefault.kinds[kind]!
    const files = dev!.files({ blockDir: '../../../../blocks/game/rules' })

    it('installs the isolated build toolchain and checks with its options', async () => {
      const isolated = await recordWrites(
        kind,
        {
          'src/index.ts': 'export {}\n',
          'src/__tests__/index.test.ts': '// a test\n',
        },
        {},
      )
      const install = JSON.parse(isolated.files['install package.json']!)
      expect(install.devDependencies).toEqual(dev!.toolchain)

      // The same test config, byte for byte, and the same setup files.
      expect(files['vitest.base.mjs']).toBe(
        isolated.files['test vitest.config.mjs'],
      )
      for (const [name, text] of Object.entries(isolated.files)) {
        if (name.startsWith('test vitest.setup')) {
          expect(files[name.slice('test '.length)]).toBe(text)
        }
      }

      // The same compile options, checked without emitting.
      const built = JSON.parse(isolated.files['compile tsconfig.json']!)
      const {
        rootDir: _rootDir,
        outDir: _outDir,
        declaration: _declaration,
        ...checked
      } = built.compilerOptions
      expect(JSON.parse(files['tsconfig.build.json']!).compilerOptions).toEqual(
        {
          ...checked,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
      )
      expect(JSON.parse(files['tsconfig.json']!).compilerOptions).toEqual({
        ...checked,
        noEmit: true,
        allowImportingTsExtensions: true,
        composite: true,
      })

      // The env's peers, which a block may not declare itself.
      const published = JSON.parse(isolated.files['published package.json']!)
      expect(dev!.peers).toEqual(published.peerDependencies ?? {})
    })

    it("points its config at the block's own source", () => {
      expect(JSON.parse(files['tsconfig.build.json']!).include).toEqual([
        '../../../../blocks/game/rules/src',
      ])
      expect(files['vitest.config.mjs']).toContain(
        "root: here('../../../../blocks/game/rules/'),",
      )
    })
  },
)

describe('stories', () => {
  it('reach the editor for kinds that keep them, never the fast build', () => {
    for (const [name, kind] of Object.entries(envDefault.kinds)) {
      const files = kind.dev!.files({ blockDir: 'b' })
      const editor = JSON.parse(files['tsconfig.json']!).include
      expect(editor).toEqual(
        kind.dev!.stories ? ['b/src', 'b/stories'] : ['b/src'],
      )
      expect(JSON.parse(files['tsconfig.build.json']!).include, name).toEqual([
        'b/src',
      ])
    }
    expect(
      Object.entries(envDefault.kinds)
        .filter(([, k]) => k.dev!.stories)
        .map(([name]) => name),
    ).toEqual(['react-client'])
  })

  it("preview with the kind's own toolchain, so there is one React and one Storybook", () => {
    const dev = envDefault.kinds['react-client']!.dev!
    expect(envDefault.preview!.toolchain).toEqual({
      ...dev.toolchain,
      ...dev.stories!.toolchain,
    })
  })
})
