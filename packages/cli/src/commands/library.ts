import { createLibrary, findEnv, resolveUniverse } from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { relative } from 'node:path'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

interface LibraryCreateFlags {
  readonly env?: string
}

// Spec L1-L2, E2, section 6 (Create a library). Works from anywhere once
// `ash setup` has recorded the universe.
export const libraryCreateCommand = buildCommand({
  func(this: AshContext, flags: LibraryCreateFlags, name: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      // An override naming an env this ash cannot build with would only fail
      // later, at the first build.
      if (flags.env) findEnv(this.envs, flags.env)
      const library = await createLibrary({
        universe,
        name,
        env: flags.env,
        exec: this.exec,
      })
      // Relative when run from inside the universe, absolute from elsewhere.
      const inside = !relative(universe.root, this.cwd).startsWith('..')
      const where = inside
        ? relative(this.cwd, library.dir) || '.'
        : library.dir
      write(this, `Created library ${name} at ${where}`)
      write(
        this,
        `Its blocks publish as ${universe.config.scope}/${name}.<block>`,
      )
    })
  },
  parameters: {
    flags: {
      env: {
        kind: 'parsed',
        parse: String,
        placeholder: 'env',
        brief: "Env for this library's blocks, overriding the universe default",
        optional: true,
      },
    },
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'name',
          brief: 'Library name: lowercase letters, digits, and dashes',
          parse: String,
        },
      ],
    },
  },
  docs: { brief: 'Add a library to your universe' },
})
