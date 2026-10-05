import {
  AshError,
  hasApp,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  type UpdateOutcome,
  updateBlocks,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'
import { describeSync } from '../sync-output.ts'

// Spec section 7 (update), S5, V8. Brings blocks onto their newest versions,
// merging changes made since their bases. Scratch versions wait for X1.
export const updateCommand = buildCommand({
  func(this: AshContext, _flags: {}, ...blocks: string[]) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const select = blocks.map((b) =>
        parseBlockRef(b, universe.config.scope, workspace.config.library),
      )
      const { outcomes } = await updateBlocks({
        workspace,
        universe,
        exec: this.exec,
        select,
        onEvent: (event) => write(this, describeSync(event)),
      })
      if (outcomes.length === 0) {
        write(
          this,
          'Nothing to update: this workspace has no blocks yet. Start one with `ash create` or `ash add`.',
        )
        return
      }
      for (const outcome of outcomes) write(this, describe(outcome))
      const moved = outcomes.some(
        (o) =>
          o.type === 'moved' || o.type === 'merged' || o.type === 'conflicted',
      )
      if (moved && (await hasApp(workspace))) {
        write(this, "Run ash init to bring your app's harness up to date.")
      }
      const stuck = outcomes.filter(
        (o) => o.type === 'conflicted' || o.type === 'unresolved',
      )
      if (stuck.length > 0) {
        throw new AshError(
          `Resolve the conflicts, marked <<<<<<< workspace, in ${stuck.map((o) => o.key).join(', ')}. For a binary file, keep the right bytes and delete the .<file>.from-<version> beside it. Then ash ship.`,
        )
      }
    })
  },
  parameters: {
    positional: {
      kind: 'array',
      parameter: {
        placeholder: 'block',
        brief:
          'Blocks (library.block) or libraries to update, every block by default',
        parse: String,
      },
    },
  },
  docs: {
    brief:
      'Bring blocks onto their newest versions, merging changes made since their bases',
  },
})

function describe(outcome: UpdateOutcome): string {
  switch (outcome.type) {
    case 'new':
      return `${outcome.key}: new, so nothing to update until it ships`
    case 'current':
      return `${outcome.key}: already on its newest version, ${outcome.version}`
    case 'moved':
      return `${outcome.key}: moved to ${outcome.to}, from ${outcome.from}`
    case 'merged':
      return `${outcome.key}: merged your change onto ${outcome.to}, from ${outcome.from}`
    case 'conflicted':
      return `${outcome.key}: merged onto ${outcome.to}, from ${outcome.from}, with conflicts in ${outcome.files.join(', ')}`
    case 'unresolved':
      return `${outcome.key}: still has conflicts from merging onto ${outcome.onto}, in ${outcome.files.join(', ')}`
  }
}
