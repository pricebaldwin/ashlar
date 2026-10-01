import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { notImplemented } from '../not-implemented.ts'

// Spec E1, K2, U8, W8, section 6 (Create).
export const createCommand = buildCommand({
  func(this: AshContext, _flags: {}, _kind: string, _block: string) {
    return notImplemented('create')
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'kind',
          brief: 'Kind of block, from its env (like node)',
          parse: String,
        },
        {
          placeholder: 'block',
          brief: 'New block, as library.block',
          parse: String,
        },
      ],
    },
  },
  docs: {
    brief: "Create a new block in the workspace from its env's template",
  },
})
