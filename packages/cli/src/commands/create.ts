import {
  AshError,
  checkNewBlock,
  createBlock,
  type NewBlock,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { relative } from 'node:path'
import type { AshContext } from '../context.ts'
import { check, expected, write } from '../expected.ts'

// Spec E1, K2, U8, W8, section 6 (Create). Either argument can be left out
// and is then asked for, so nobody has to remember an env's kinds. The block
// is asked first: its library decides the env, and so the kinds on offer. A
// lone argument with a dot is the block, since a block always has one (U8).
// Not interactive, a missing argument is an error naming it, as a missing
// flag is for flagOrAsk.
export const createCommand = buildCommand({
  func(this: AshContext, _flags: {}, first?: string, second?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const [kindArg, blockArg] =
        second === undefined && first?.includes('.')
          ? [undefined, first]
          : [first, second]
      const target = async (text: string): Promise<NewBlock> => {
        const ref = parseBlockRef(text, universe.config.scope)
        if (ref.type === 'library') {
          throw new AshError(
            `"${text}" is a library. Name the new block as ${ref.library}.<block>.`,
          )
        }
        if (ref.version) {
          throw new AshError(
            `"${text}": ship assigns versions, so leave off @${ref.version}`,
          )
        }
        return checkNewBlock({
          workspace,
          universe,
          envs: this.envs,
          library: ref.library,
          block: ref.block,
        })
      }
      const block = await target(blockArg ?? (await askBlock(this, target)))
      const kind = kindArg ?? (await askKind(this, block))
      const created = await createBlock({
        workspace,
        universe,
        envs: this.envs,
        kind,
        library: block.library,
        block: block.block,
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
          brief: 'Kind of block, from its env (like node); asked when left out',
          parse: String,
          optional: true,
        },
        {
          placeholder: 'block',
          brief: 'New block, as library.block; asked when left out',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: {
    brief: "Create a new block in the workspace from its env's template",
    fullDescription:
      "Create a new block in the workspace from its env's template, at blocks/<library>/<block>/. Give only the block (ash create smoke.hello) to pick its kind from a list, or nothing to be asked for both; ash template list shows the kinds. Not interactive, both are required.",
  },
})

// Checked as it is typed, so a missing library or a block that already
// exists is asked again rather than found after the kind is picked.
async function askBlock(
  ctx: AshContext,
  target: (text: string) => Promise<NewBlock>,
): Promise<string> {
  if (!ctx.interactive) {
    throw new AshError(
      'the block is required when not running interactively: ash create <kind> <library>.<block>',
    )
  }
  const valid = check(target)
  return ctx.prompt.text('New block, as library.block?', {
    validate: (answer) =>
      answer ? valid(answer) : 'Enter the new block, like smoke.hello',
  })
}

async function askKind(ctx: AshContext, block: NewBlock): Promise<string> {
  const { env } = block
  const kinds = Object.keys(env.kinds)
  if (!ctx.interactive) {
    throw new AshError(
      `the kind is required when not running interactively: ash create <kind> ${block.key}. ${env.id} has: ${kinds.join(', ')}.`,
    )
  }
  const hints = Object.fromEntries(
    Object.entries(env.kinds).map(([name, kind]) => [name, kind.description]),
  )
  return ctx.prompt.select(`What kind of block is ${block.key}?`, kinds, hints)
}
