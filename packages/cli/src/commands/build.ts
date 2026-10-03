import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { runVerify } from '../verify-output.ts'

interface BuildFlags {
  readonly isolated?: boolean
}

// Spec B1, B2, W3. Type-checks each block's source in place in the workspace
// harness, with the blocks that depend on it. With --isolated, builds what
// ship would make instead, installing only declared dependencies, and writes
// nothing.
export const buildBlocksCommand = buildCommand({
  func(this: AshContext, flags: BuildFlags, ...blocks: string[]) {
    return runVerify(this, 'build', flags.isolated ?? false, blocks)
  },
  parameters: {
    flags: {
      isolated: {
        kind: 'boolean',
        brief: 'Install only declared dependencies and build in isolation',
        optional: true,
        withNegated: false,
      },
    },
    positional: {
      kind: 'array',
      parameter: {
        placeholder: 'block',
        brief:
          'Blocks (library.block) or libraries to build, every changed block by default',
        parse: String,
      },
    },
  },
  docs: { brief: 'Build blocks in the workspace' },
})
