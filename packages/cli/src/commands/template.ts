import {
  AshError,
  checkTemplateName,
  createTemplate,
  findLibrary,
  findWorkspaceBlock,
  newBlockEnv,
  parseBlockRef,
  resolveUniverse,
  resolveWorkspace,
  type SyncEvent,
  templatesFor,
  type WorkspaceBlock,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { check, expected, flagOrAsk, write } from '../expected.ts'
import { describeSync } from '../sync-output.ts'

// Spec E1, E2, K2, K4-K7: what `ash create` can write a new block from. That
// is one template per kind of the env a new block resolves to, then the
// universe's own templates of a kind that env has. Works from anywhere once
// `ash setup` has recorded the universe.
export const templateListCommand = buildCommand({
  func(this: AshContext, _flags: {}, library?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const config =
        library === undefined
          ? undefined
          : (await findLibrary(universe, library)).config
      const env = newBlockEnv(this.envs, universe.config, config)
      const { offered, unavailable } = await templatesFor(universe, env)
      const kinds = offered.filter((t) => t.source === 'env')
      const own = offered.filter((t) => t.source === 'universe')
      const width = Math.max(...offered.map((t) => t.name.length))
      const row = (name: string, text: string) =>
        write(this, `  ${name.padEnd(width)}  ${text}`)
      write(
        this,
        library === undefined
          ? `Templates from ${env.id}, the universe's env, one per kind:`
          : `Templates for library ${library}, from ${env.id}, one per kind:`,
      )
      write(this, '')
      for (const t of kinds) row(t.name, t.description)
      if (own.length > 0) {
        write(this, '')
        write(this, "The universe's own, in _templates/:")
        write(this, '')
        for (const t of own) row(t.name, `${t.description} (${t.kind})`)
      }
      if (unavailable.length > 0) {
        const names = unavailable.map((t) => `${t.name} (${t.kind})`)
        write(this, '')
        write(
          this,
          `Not offered here, since ${env.id} has no such kind: ${names.join(', ')}`,
        )
      }
      write(this, '')
      write(
        this,
        'Create a block with ash create <template> <library>.<block>, or leave out the template to pick one.',
      )
      write(
        this,
        'Make a template from a workspace block with ash template create <name> --from <library>.<block>.',
      )
    })
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'library',
          brief: 'Library whose env to list, when it sets its own',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: { brief: 'List the templates ash create writes new blocks from' },
})

interface TemplateCreateFlags {
  readonly from?: string
  readonly description?: string
  readonly replace?: boolean
}

// Spec K4-K8, V8, L3. Makes a template of the universe's own from a block in
// this workspace, so nobody edits the universe by hand, and commits it.
export const templateCreateCommand = buildCommand({
  func(this: AshContext, flags: TemplateCreateFlags, name: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const workspace = await resolveWorkspace({ cwd: this.cwd, universe })
      const replace = flags.replace ?? false
      // Before asking anything, so a bad name doesn't waste the answers.
      await checkTemplateName({ universe, envs: this.envs, name, replace })
      const source = async (text: string): Promise<WorkspaceBlock> => {
        const ref = parseBlockRef(
          text,
          universe.config.scope,
          workspace.config.library,
        )
        if (ref.type === 'library') {
          throw new AshError(
            `"${text}" is a library. Name one of its blocks, as ${ref.library}.<block>.`,
          )
        }
        if (ref.version) {
          throw new AshError(
            `"${text}": a template is made from the block in this workspace, so leave off @${ref.version}`,
          )
        }
        return findWorkspaceBlock(workspace, ref.library, ref.block)
      }
      const from = await source(
        await flagOrAsk(
          this,
          'from',
          flags.from,
          'Make it from which workspace block, as library.block?',
          { validate: check(source) },
        ),
      )
      const description = await flagOrAsk(
        this,
        'description',
        flags.description,
        `What is ${name} for, in one line?`,
        {
          validate: (answer) =>
            answer ? undefined : 'Enter one line on what the template is for',
        },
      )
      // The push is reported last, after what was created.
      let pushed: SyncEvent | undefined
      const template = await createTemplate({
        universe,
        envs: this.envs,
        name,
        from,
        description,
        replace,
        exec: this.exec,
        onEvent: (event) => {
          if (event.type === 'pushed') pushed = event
          else write(this, describeSync(event))
        },
      })
      if (template.status === 'unchanged') {
        write(
          this,
          `Template ${name} at ${template.dir} already matches ${from.key}, so nothing changed`,
        )
      } else {
        const done = template.status === 'added' ? 'Created' : 'Replaced'
        write(
          this,
          `${done} template ${name} from ${from.key} (${template.kind}) at ${template.dir}`,
        )
      }
      write(this, `Use it with ash create ${name} <library>.<block>`)
      if (pushed) write(this, describeSync(pushed))
    })
  },
  parameters: {
    flags: {
      from: {
        kind: 'parsed',
        parse: String,
        placeholder: 'block',
        brief: 'Workspace block to make it from, as library.block',
        optional: true,
      },
      description: {
        kind: 'parsed',
        parse: String,
        placeholder: 'text',
        brief: 'One line on what it is for, shown where ash create offers it',
        optional: true,
      },
      replace: {
        kind: 'boolean',
        brief: 'Overwrite the template of the same name',
        optional: true,
        withNegated: false,
      },
    },
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'name',
          brief:
            "Template name: lowercase letters, digits, and dashes, and not a kind's",
          parse: String,
        },
      ],
    },
  },
  docs: {
    brief: 'Make a template for ash create from a block in this workspace',
    fullDescription:
      "Make a template of the universe's own from a block in this workspace, at _templates/<name>/ in the universe, and commit it. It keeps the block's files, dependencies, and kind; ash create <name> <library>.<block> then starts new blocks from it. Templates only seed new blocks, so replacing one (--replace) changes nothing that has shipped. Not interactive, --from and --description are required.",
  },
})
