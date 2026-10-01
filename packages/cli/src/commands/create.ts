import {
  AshError,
  createBlock,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { relative } from 'node:path'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec E1, K2, U8, W8, section 6 (Create).
export const createCommand = buildCommand({
  func(this: AshContext, _flags: {}, kind: string, block: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const ref = parseBlockRef(block, universe.config.scope)
      if (ref.type === 'library') {
        throw new AshError(
          `"${block}" is a library. Name the new block as ${ref.library}.<block>.`,
        )
      }
      if (ref.version) {
        throw new AshError(
          `"${block}": ship assigns versions, so leave off @${ref.version}`,
        )
      }
      const created = await createBlock({
        workspace,
        universe,
        envs: this.envs,
        kind,
        library: ref.library,
        block: ref.block,
      })
      write(
        this,
        `Created ${created.name} at ${relative(this.cwd, created.dir)} (${created.kind}, ${created.envId})`,
      )
      write(this, 'Next: write it and its tests, then ash ship')
    })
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
