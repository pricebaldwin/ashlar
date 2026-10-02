import { findLibrary, newBlockEnv, resolveUniverse } from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec E1, E2, K2: what `ash create` can write a new block from, which for
// now is one template per kind of the env a new block resolves to. Templates
// of a universe's own come later (spec question 22). Works from anywhere
// once `ash setup` has recorded the universe.
export const templateListCommand = buildCommand({
  func(this: AshContext, _flags: {}, library?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const config =
        library === undefined
          ? undefined
          : (await findLibrary(universe, library)).config
      const env = newBlockEnv(this.envs, universe.config, config)
      const kinds = Object.entries(env.kinds)
      const width = Math.max(...kinds.map(([name]) => name.length))
      write(
        this,
        library === undefined
          ? `Templates from ${env.id}, the universe's env, one per kind:`
          : `Templates for library ${library}, from ${env.id}, one per kind:`,
      )
      write(this, '')
      for (const [name, kind] of kinds) {
        write(this, `  ${name.padEnd(width)}  ${kind.description}`)
      }
      write(this, '')
      write(
        this,
        'Create a block with ash create <kind> <library>.<block>, or leave out the kind to pick one.',
      )
    })
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'library',
          brief: 'Library whose env to list, when it sets its own',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: { brief: 'List the templates ash create writes new blocks from' },
})
