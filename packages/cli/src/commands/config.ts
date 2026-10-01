import {
  AshError,
  findUniverseRoot,
  isUniverse,
  loadUniverse,
  readUserConfig,
  userConfigExists,
  userConfigPath,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

interface ConfigFlags {
  readonly path?: boolean
}

// Spec V7. Shows where the user config lives and what it says, including the
// universe every other command would use. Reports only; `ash setup` is what
// changes it.
export const configCommand = buildCommand({
  func(this: AshContext, flags: ConfigFlags) {
    return expected(async () => {
      const file = userConfigPath(this.configDir)
      if (flags.path) {
        write(this, file)
        return
      }
      const row = (label: string, value: string) =>
        write(this, `${label.padEnd(13)}${value}`)

      const created = await userConfigExists(this.configDir)
      row('Config file', created ? file : `${file} (not created yet)`)
      const { universe: configured } = await readUserConfig(this.configDir)

      // The same choice resolveUniverse makes: the universe this directory is
      // in, then the one the config file names.
      const here = await findUniverseRoot(this.cwd)
      const root = here ?? configured
      if (!root) {
        row('Universe', 'none. Run `ash setup` to create or clone one.')
        return
      }
      const note =
        here && here !== configured
          ? configured
            ? ` (this directory; the config file names ${configured})`
            : ' (this directory)'
          : ''
      row('Universe', `${root}${note}`)
      if (!(await isUniverse(root))) {
        throw new AshError(
          `${root} is not a universe any more. Run \`ash setup\` to point at it again.`,
        )
      }

      const { config } = await loadUniverse(root)
      row('Scope', config.scope)
      // The universe's own scope first, since that is where it publishes.
      const registries = Object.entries(config.registries).sort(
        ([a], [b]) => Number(b === config.scope) - Number(a === config.scope),
      )
      registries.forEach(([scope, url], i) => {
        const target = scope === config.scope ? ' (publishes here)' : ''
        row(i === 0 ? 'Registries' : '', `${scope} ${url}${target}`)
      })
      row('Env', config.env)
      row('Publish', config.publish)
    })
  },
  parameters: {
    flags: {
      path: {
        kind: 'boolean',
        brief: 'Print only the config file path',
        optional: true,
        withNegated: false,
      },
    },
  },
  docs: { brief: 'Show where your config lives and what it says' },
})
