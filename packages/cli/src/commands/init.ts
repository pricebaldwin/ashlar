import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { notImplemented } from '../not-implemented.ts'

// Spec W1-W3, W7. No flags: the universe is the one `ash setup` recorded
// (V6, V7), so a workspace never has to be told where it is.
export const initCommand = buildCommand({
  func(this: AshContext) {
    return notImplemented('init')
  },
  parameters: {},
  docs: { brief: 'Set up the current directory as a workspace' },
})
