import { initWorkspace, resolveUniverse } from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec W1-W3, W7. No flags: the universe is the one `ash setup` recorded
// (V6, V7), so a workspace never has to be told where it is.
export const initCommand = buildCommand({
  func(this: AshContext) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const { workspace, created } = await initWorkspace({
        dir: this.cwd,
        universe,
      })
      const { scope } = workspace.config
      if (!created) {
        write(this, `Already a workspace for ${scope} at ${workspace.root}`)
        return
      }
      write(this, `Created a workspace for ${scope} at ${workspace.root}`)
      write(
        this,
        'Next: ash create <template> <library>.<block> (ash template list shows the templates)',
      )
    })
  },
  parameters: {},
  docs: { brief: 'Set up the current directory as a workspace' },
})
