// How a workspace previews its react-client blocks: Storybook (spec U5,
// section 8), as one package of the workspace harness. It installs the
// react-client toolchain plus Storybook, so pnpm gives it and the blocks one
// React and one Storybook. Not a kind's lifecycle step, and not build
// output, so it can change within an env version (E8).

import type { EnvPreview, PreviewContext } from '@ashlar/core'
import { reactClientKind } from './react-client-kind.ts'

const { dev } = reactClientKind

export const storybookPreview: EnvPreview = {
  name: 'Storybook',
  toolchain: { ...dev!.toolchain, ...dev!.stories!.toolchain },
  output: ['index.json', 'iframe.html'],
  appConfigs: [
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.js',
    'vite.config.mjs',
  ],
  files: (ctx) => ({
    '.storybook/main.js': main(ctx),
    ...(ctx.previewFile && {
      // The workspace's preview file: its default export is Storybook's
      // preview, with its decorators, parameters, and style imports.
      '.storybook/preview.js': `export { default } from ${quote(
        fromConfig(ctx.previewFile),
      )}\n`,
    }),
  }),
  serve: ({ port, interactive }) => ({
    command: 'node_modules/.bin/storybook',
    args: [
      'dev',
      '--config-dir',
      '.storybook',
      '--disable-telemetry',
      '--no-version-updates',
      // This machine only, as Vite's own default: the server reads the whole
      // workspace (server.fs.allow below), so it isn't for the network.
      '--host',
      'localhost',
      ...(port === undefined ? [] : ['--port', String(port), '--exact-port']),
      // Not interactive: ask nothing and open no browser.
      ...(interactive ? [] : ['--ci']),
    ],
  }),
  build: ({ outDir }) => ({
    command: 'node_modules/.bin/storybook',
    args: [
      'build',
      '--config-dir',
      '.storybook',
      '--output-dir',
      outDir,
      '--disable-telemetry',
    ],
  }),
}

// main.js, in the preview package's .storybook/. Plain ESM, so loading it
// needs no TypeScript. Paths in the context are relative to the package,
// one level up from here.
function main(ctx: PreviewContext): string {
  const framework = ctx.appConfig
    ? `{
    name: '@storybook/react-vite',
    // The app's own Vite config, so its plugins (Tailwind, say) apply.
    options: { builder: { viteConfigPath: here(${quote(fromConfig(ctx.appConfig))}) } },
  }`
    : `'@storybook/react-vite'`
  const stories = ctx.blocks
    .map(
      (b) =>
        `    {
      directory: ${quote(fromConfig(b.dir))},
      files: ${quote(storyGlob(b.suffixes))},
      titlePrefix: ${quote(b.key)},
    },`,
    )
    .join('\n')
  const reads = ctx.reads
    .map((dir) => `here(${quote(fromConfig(dir))})`)
    .join(', ')
  return `import { fileURLToPath } from 'node:url'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))

export default {
  framework: ${framework},
  stories: [
${stories}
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
        allow: [...(config.server?.fs?.allow ?? []), ${reads}],
      },
    },
  }),
}
`
}

// A path relative to the preview package, made relative to .storybook/.
function fromConfig(path: string): string {
  return `../${path}`
}

// The files Storybook finds in a story directory, like
// "**/*@(.stories.tsx|.stories.ts)".
function storyGlob(suffixes: readonly string[]): string {
  return suffixes.length === 1
    ? `**/*${suffixes[0]}`
    : `**/*@(${suffixes.join('|')})`
}

function quote(text: string): string {
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}
