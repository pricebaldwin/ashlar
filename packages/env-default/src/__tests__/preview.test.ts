import { describe, expect, it } from 'vitest'
import { storybookPreview } from '../preview.ts'

const blocks = [
  {
    key: 'game.board',
    dir: '../../../blocks/game/board/stories',
    suffixes: ['.stories.tsx', '.stories.ts'],
  },
]
const reads = ['..', '../../../blocks', '../../..']

describe('storybookPreview', () => {
  it("writes Storybook's config, finding each block's stories under its key", () => {
    const files = storybookPreview.files({ blocks, reads })
    expect(Object.keys(files)).toEqual(['.storybook/main.js'])
    expect(files['.storybook/main.js']).toMatchInlineSnapshot(`
      "import { fileURLToPath } from 'node:url'

      const here = (path) => fileURLToPath(new URL(path, import.meta.url))

      export default {
        framework: '@storybook/react-vite',
        stories: [
          {
            directory: '../../../../blocks/game/board/stories',
            files: '**/*@(.stories.tsx|.stories.ts)',
            titlePrefix: 'game.board',
          },
        ],
        core: { disableTelemetry: true, disableWhatsNewNotifications: true },
        // react-docgen-typescript needs TypeScript's JS API, which TypeScript 7
        // doesn't have; react-docgen reads the source itself.
        typescript: { reactDocgen: 'react-docgen' },
        viteFinal: (config) => ({
          ...config,
          oxc: { ...config.oxc, jsx: { runtime: 'automatic', importSource: 'react' } },
          // One React for the app's files and the blocks'.
          resolve: { ...config.resolve, dedupe: ['react', 'react-dom'] },
          // The blocks and the workspace sit outside this package, where Vite
          // would otherwise refuse to serve from.
          server: {
            ...config.server,
            fs: {
              ...config.server?.fs,
              allow: [...(config.server?.fs?.allow ?? []), here('../..'), here('../../../../blocks'), here('../../../..')],
            },
          },
        }),
      }
      "
    `)
  })

  it("uses the app's own Vite config and the workspace's preview file when there are any", () => {
    const files = storybookPreview.files({
      blocks,
      reads,
      appConfig: '../../../vite.config.ts',
      previewFile: '../../../stories.preview.tsx',
    })
    expect(files['.storybook/main.js']).toContain(
      `    name: '@storybook/react-vite',
    // The app's own Vite config, so its plugins (Tailwind, say) apply.
    options: { builder: { viteConfigPath: here('../../../../vite.config.ts') } },`,
    )
    expect(files['.storybook/preview.js']).toBe(
      "export { default } from '../../../../stories.preview.tsx'\n",
    )
  })

  it('serves without asking anything when not interactive, and builds to a directory', () => {
    expect(storybookPreview.serve({ interactive: true })).toEqual({
      command: 'node_modules/.bin/storybook',
      args: [
        'dev',
        '--config-dir',
        '.storybook',
        '--disable-telemetry',
        '--no-version-updates',
        '--host',
        'localhost',
      ],
    })
    expect(
      storybookPreview.serve({ port: 6010, interactive: false }).args,
    ).toEqual([
      'dev',
      '--config-dir',
      '.storybook',
      '--disable-telemetry',
      '--no-version-updates',
      '--host',
      'localhost',
      '--port',
      '6010',
      '--exact-port',
      '--ci',
    ])
    expect(storybookPreview.build({ outDir: '/tmp/out' }).args).toEqual([
      'build',
      '--config-dir',
      '.storybook',
      '--output-dir',
      '/tmp/out',
      '--disable-telemetry',
    ])
  })
})
