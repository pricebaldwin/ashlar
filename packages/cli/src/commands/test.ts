import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { runVerify } from '../verify-output.ts'

interface TestFlags {
  readonly isolated?: boolean
}

// Spec U1, B1, B3. With --isolated, builds and tests what ship would make,
// merges and dependents included, and writes nothing. The fast test in the
// workspace harness waits for W3.
export const testCommand = buildCommand({
  func(this: AshContext, flags: TestFlags, ...blocks: string[]) {
    return runVerify(this, 'test', flags.isolated ?? false, blocks)
  },
  parameters: {
    flags: {
      isolated: {
        kind: 'boolean',
        brief:
          'Build and test in isolation exactly what ship would, committing nothing',
        optional: true,
        withNegated: false,
      },
    },
    positional: {
      kind: 'array',
      parameter: {
        placeholder: 'block',
        brief:
          'Blocks (library.block) or libraries to test, every changed block by default',
        parse: String,
      },
    },
  },
  docs: { brief: 'Test blocks in the workspace' },
})
