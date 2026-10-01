import {
  AshError,
  assertScope,
  type Check,
  checkRegistryLogin,
  checkToolchain,
  cloneUniverse,
  createUniverse,
  dirProblem,
  dirState,
  type GitIdentity,
  isUniverse,
  listLibraries,
  loadUniverse,
  normalizeRegistryUrl,
  normalizeScope,
  publishTarget,
  readGitIdentity,
  readUserConfig,
  setRepoIdentity,
  type Universe,
  updateUserConfig,
  userConfigPath,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import { join } from 'node:path'
import type { AshContext } from '../context.ts'
import { check, expected, flagOrAsk, resolvePath, write } from '../expected.ts'
import type { Validate } from '../prompt.ts'

interface SetupFlags {
  readonly dir?: string
  readonly from?: string
  readonly scope?: string
  readonly registry?: string
  readonly gitName?: string
  readonly gitEmail?: string
}

const CREATE = 'Create a new universe'
const CLONE = 'Clone an existing universe'

type Plan =
  | {
      readonly mode: 'create'
      readonly dir: string
      readonly scope: string
      readonly registry: string
    }
  | { readonly mode: 'clone'; readonly url: string; readonly dir: string }
  | { readonly mode: 'existing'; readonly root: string }

// Spec V7, section 6 (Set up). Safe to rerun: it reports what is already in
// place and asks only about what is missing.
export const setupCommand = buildCommand({
  func(this: AshContext, flags: SetupFlags) {
    return expected(async () => {
      const env = this.envs[0]
      if (!env) throw new AshError('this ash has no env to give a new universe')

      write(this, 'Toolchain')
      const tools = await checkToolchain(this.exec, this.cwd)
      for (const check of tools)
        report(this, check, `${check.name} ${check.detail}`)
      const has = (tool: string) => tools.some((c) => c.name === tool && c.ok)
      if (!has('git')) {
        throw new AshError(
          'git is required to create or clone a universe. Install it and run `ash setup` again.',
        )
      }

      const before = (await readUserConfig(this.configDir)).universe
      const plan = await decide(this, flags, before)
      // Asked before anything commits, since a new universe commits at once.
      const found = await readGitIdentity(
        this.exec,
        plan.mode === 'existing' ? plan.root : this.cwd,
      )
      const identity = await chooseIdentity(this, flags, found)
      const { universe, mode } = await carryOut(
        this,
        flags,
        plan,
        env.id,
        identity,
      )

      write(this, 'Universe')
      const verb = { create: 'created', clone: 'cloned', existing: 'using' }[
        mode
      ]
      const was = before && before !== universe.root ? ` (was ${before})` : ''
      write(
        this,
        `  ok    ${verb} ${universe.config.scope} at ${universe.root}${was}`,
      )

      write(this, 'Git identity')
      const shown = identity ?? found!
      const where = identity ? ', set on the universe repo only' : ''
      write(this, `  ok    commits as ${shown.name} <${shown.email}>${where}`)

      write(this, 'Registry')
      const url = publishTarget(universe.config)
      if (has('npm')) {
        const login = await checkRegistryLogin(this.exec, url)
        report(this, login, `${url} ${login.detail}`)
      } else {
        write(this, `  warn  ${url} not checked, since npm is missing`)
      }

      await updateUserConfig(this.configDir, { universe: universe.root })
      write(this, `Saved to ${userConfigPath(this.configDir)}`)
      if ((await listLibraries(universe)).length === 0) {
        write(this, 'Next: ash library create <name>')
      }
    })
  },
  parameters: {
    flags: {
      dir: text('path', 'Where the universe lives, or an existing one to use'),
      from: text(
        'git-url',
        'Clone an existing universe instead of creating one',
      ),
      scope: text('scope', 'npm scope for a new universe, like @acme'),
      registry: text(
        'url',
        'npm-compatible registry a new universe publishes to',
      ),
      gitName: text('name', 'Name for commits, if git has none configured'),
      gitEmail: text('email', 'Email for commits, if git has none configured'),
    },
  },
  docs: {
    brief: 'Create or clone your universe and check this machine is ready',
  },
})

function text(placeholder: string, brief: string) {
  return {
    kind: 'parsed',
    parse: String,
    placeholder,
    brief,
    optional: true,
  } as const
}

function report(ctx: AshContext, check: Check, line: string): void {
  write(ctx, `  ${check.ok ? 'ok  ' : 'warn'}  ${line}`)
}

// What to do about the universe: flags win, then the one already configured,
// then a question.
async function decide(
  ctx: AshContext,
  flags: SetupFlags,
  configured: string | undefined,
): Promise<Plan> {
  if (flags.from !== undefined) return clonePlan(ctx, flags)
  if (flags.dir !== undefined) {
    const root = resolvePath(ctx, flags.dir)
    if (!(await isUniverse(root))) return createPlan(ctx, flags)
    if (flags.scope !== undefined || flags.registry !== undefined) {
      throw new AshError(
        `${root} is already a universe. Drop --scope and --registry to use it as it is.`,
      )
    }
    return { mode: 'existing', root }
  }
  if (flags.scope !== undefined || flags.registry !== undefined) {
    return createPlan(ctx, flags)
  }
  if (configured && (await isUniverse(configured))) {
    return { mode: 'existing', root: configured }
  }
  if (!ctx.interactive) {
    throw new AshError(
      '--scope and --registry (to create a universe) or --from (to clone one) are required when not running interactively',
    )
  }
  const question = configured
    ? `${configured} is not a universe any more.`
    : 'No universe is set up on this machine yet.'
  const choice = await ctx.prompt.select(question, [CREATE, CLONE])
  return choice === CLONE ? clonePlan(ctx, flags) : createPlan(ctx, flags)
}

// Asks where first, so pointing at an existing universe skips the questions
// only a new one needs.
async function createPlan(ctx: AshContext, flags: SetupFlags): Promise<Plan> {
  const dir = resolvePath(
    ctx,
    await flagOrAsk(
      ctx,
      'dir',
      flags.dir,
      'Where should the universe live? (a new or empty directory, or an existing universe)',
      {
        fallback: join(ctx.home, 'universe'),
        validate: dirCheck(ctx, { allowUniverse: true }),
      },
    ),
  )
  if (await isUniverse(dir)) return { mode: 'existing', root: dir }
  const scope = normalizeScope(
    await flagOrAsk(
      ctx,
      'scope',
      flags.scope,
      'npm scope every block is published under (like @acme)',
      {
        validate: check((answer) => {
          if (!answer) throw new AshError('Enter an npm scope, like @acme')
          assertScope(normalizeScope(answer))
        }),
      },
    ),
  )
  const registry = await flagOrAsk(
    ctx,
    'registry',
    flags.registry,
    `Registry URL to publish ${scope} to`,
    { validate: check(normalizeRegistryUrl) },
  )
  return { mode: 'create', dir, scope, registry }
}

async function clonePlan(ctx: AshContext, flags: SetupFlags): Promise<Plan> {
  const answer = await flagOrAsk(
    ctx,
    'from',
    flags.from,
    'Git URL (or path) of the universe to clone',
    { validate: (a) => (a ? undefined : 'Enter a git URL or path') },
  )
  // A local path typed at a prompt gets no shell to expand its ~.
  const url = answer.startsWith('~/') ? resolvePath(ctx, answer) : answer
  const name = url
    .replace(/\/+$/, '')
    .split(/[/:]/)
    .pop()!
    .replace(/\.git$/, '')
  const dir = resolvePath(
    ctx,
    await flagOrAsk(ctx, 'dir', flags.dir, 'Where should the clone go?', {
      fallback: join(ctx.home, name || 'universe'),
      validate: dirCheck(ctx, { allowUniverse: false }),
    }),
  )
  return { mode: 'clone', url, dir }
}

function dirCheck(
  ctx: AshContext,
  opts: { readonly allowUniverse: boolean },
): Validate {
  return async (answer) => {
    if (!answer) return 'Enter a directory'
    const dir = resolvePath(ctx, answer)
    const state = await dirState(dir)
    if (state === 'universe' && opts.allowUniverse) return undefined
    return dirProblem(dir, state)
  }
}

// Creates, clones, or loads the universe. A clone can fail in ways only
// trying shows (a mistyped URL, no access), so when the URL was typed at a
// prompt, a failed clone asks again instead of ending setup.
async function carryOut(
  ctx: AshContext,
  flags: SetupFlags,
  first: Plan,
  envId: string,
  identity: GitIdentity | undefined,
): Promise<{ readonly universe: Universe; readonly mode: Plan['mode'] }> {
  let plan = first
  for (;;) {
    try {
      if (plan.mode === 'create') {
        const universe = await createUniverse({
          ...plan,
          env: envId,
          exec: ctx.exec,
          identity,
        })
        return { universe, mode: plan.mode }
      }
      if (plan.mode === 'clone') {
        const universe = await cloneUniverse({
          ...plan,
          exec: ctx.exec,
          identity,
        })
        return { universe, mode: plan.mode }
      }
      const universe = await loadUniverse(plan.root)
      if (identity) await setRepoIdentity(ctx.exec, universe.root, identity)
      return { universe, mode: plan.mode }
    } catch (error) {
      const retry =
        error instanceof AshError &&
        plan.mode === 'clone' &&
        ctx.interactive &&
        flags.from === undefined
      if (!retry) throw error
      ctx.prompt.warn(error.message)
      plan = await clonePlan(ctx, { ...flags, dir: undefined })
    }
  }
}

// An identity to set on the universe repo: the one given by flags, or asked
// for when git has none. Undefined means git's own identity is fine.
async function chooseIdentity(
  ctx: AshContext,
  flags: SetupFlags,
  found: GitIdentity | undefined,
): Promise<GitIdentity | undefined> {
  if (found && flags.gitName === undefined && flags.gitEmail === undefined) {
    return undefined
  }
  return {
    name: await flagOrAsk(
      ctx,
      'git-name',
      flags.gitName ?? found?.name,
      'Your name, for commits to the universe',
      { validate: (a) => (a ? undefined : 'Enter a name') },
    ),
    email: await flagOrAsk(
      ctx,
      'git-email',
      flags.gitEmail ?? found?.email,
      'Your email, for commits to the universe',
      {
        validate: (a) =>
          /^[^\s@]+@[^\s@]+$/.test(a) ? undefined : 'Enter an email address',
      },
    ),
  }
}
