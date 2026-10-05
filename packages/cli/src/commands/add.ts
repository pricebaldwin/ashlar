import { relative } from 'node:path'
import {
  addBlocks,
  hasApp,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  versionLabel,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec W6, section 6 (Add). Reads the universe's local checkout, without
// fetching, like `ash create`.
export const addCommand = buildCommand({
  func(this: AshContext, _flags: {}, block: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const ref = parseBlockRef(
        block,
        universe.config.scope,
        workspace.config.library,
      )
      const { added, skipped } = await addBlocks({ workspace, universe, ref })
      for (const b of added) {
        write(
          this,
          `Added ${versionLabel(b.version)} at ${relative(this.cwd, b.dir)}`,
        )
        if (b.newest) {
          write(
            this,
            `  The newest ${b.key} is ${b.newest}: a change made here has to merge onto it.`,
          )
        }
      }
      for (const { key, why } of skipped) write(this, `Left out ${key}: ${why}`)
      if (added.length > 0) {
        write(this, 'Next: make your changes, then ash ship')
        if (await hasApp(workspace)) {
          write(this, 'Run ash init to link them into your app.')
        }
      }
    })
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'block[@version]',
          brief:
            'library.block, or a library for all its blocks; newest version by default',
          parse: String,
        },
      ],
    },
  },
  docs: {
    brief: 'Pull a block version into the workspace and record it as the base',
  },
})
