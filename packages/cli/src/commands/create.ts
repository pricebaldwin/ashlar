import {
  AshError,
  checkNewBlock,
  createBlock,
  hasApp,
  type NewBlock,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  templatesFor,
  type Universe,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { relative } from 'node:path'
import type { AshContext } from '../context.ts'
import { check, expected, write } from '../expected.ts'

// Spec E1, K2, K4-K7, U8, W8, section 6 (Create). The template is a kind of
// the block's env or one of the universe's own. Either argument can be left
// out and is then asked for, so nobody has to remember the templates. The
// block is asked first: its library decides the env, and so the templates on
// offer. A lone argument with a dot is the block, since a block always has
// one (U8). Not interactive, a missing argument is an error naming it, as a
// missing flag is for flagOrAsk.
export const createCommand = buildCommand({
  func(this: AshContext, _flags: {}, first?: string, second?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const [templateArg, blockArg] =
        second === undefined && first?.includes('.')
          ? [undefined, first]
          : [first, second]
      const target = async (text: string): Promise<NewBlock> => {
        const ref = parseBlockRef(
          text,
          universe.config.scope,
          workspace.config.library,
        )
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
      const block = await target(
        blockArg ?? (await askBlock(this, target, workspace.config.library)),
      )
      const template = templateArg ?? (await askTemplate(this, universe, block))
      const created = await createBlock({
        workspace,
        universe,
        envs: this.envs,
        template,
        library: block.library,
        block: block.block,
      })
      const from =
        created.template.source === 'universe'
          ? `${created.template.name} template, `
          : ''
      write(
        this,
        `Created ${created.name} at ${relative(this.cwd, created.dir)} (${from}${created.kind}, ${created.envId})`,
      )
      write(this, 'Next: write it and its tests, then ash ship')
      if (await hasApp(workspace)) {
        write(this, 'Run ash init to link it into your app.')
      }
    })
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'template',
          brief:
            "Template to start from: a kind of its env (like node) or one of the universe's; asked when left out",
          parse: String,
          optional: true,
        },
        {
          placeholder: 'block',
          brief:
            'New block, as library.block, or .block in the default library; asked when left out',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: {
    brief: 'Create a new block in the workspace from a template',
    fullDescription:
      "Create a new block in the workspace from a template, at blocks/<library>/<block>/. A template is a kind of the block's env, or one of the universe's own. Give only the block (ash create smoke.hello) to pick its template from a list, or nothing to be asked for both; ash template list shows the templates. Not interactive, both are required.",
  },
})

// Checked as it is typed, so a missing library or a block that already
// exists is asked again rather than found after the template is picked.
async function askBlock(
  ctx: AshContext,
  target: (text: string) => Promise<NewBlock>,
  library: string | undefined,
): Promise<string> {
  if (!ctx.interactive) {
    throw new AshError(
      `the block is required when not running interactively: ash create <template> ${library ? '' : '<library>'}.<block>`,
    )
  }
  const valid = check(target)
  return ctx.prompt.text(
    library
      ? `New block, as library.block or .block for ${library}?`
      : 'New block, as library.block?',
    {
      validate: (answer) =>
        answer ? valid(answer) : 'Enter the new block, like smoke.hello',
    },
  )
}

async function askTemplate(
  ctx: AshContext,
  universe: Universe,
  block: NewBlock,
): Promise<string> {
  const { offered } = await templatesFor(universe, block.env)
  const names = offered.map((t) => t.name)
  if (!ctx.interactive) {
    throw new AshError(
      `the template is required when not running interactively: ash create <template> ${block.key}. For ${block.env.id} there are: ${names.join(', ')}.`,
    )
  }
  const hints = Object.fromEntries(
    offered.map((t) => [
      t.name,
      t.source === 'universe' ? `${t.description} (${t.kind})` : t.description,
    ]),
  )
  return ctx.prompt.select(`What should ${block.key} start from?`, names, hints)
}
