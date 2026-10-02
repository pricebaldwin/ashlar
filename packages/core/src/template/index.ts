// Templates: what `ash create` writes a new block from. Each kind of an env
// has a built-in template of its own name. A universe adds its own at
// _templates/<name>/: starter files plus the kind they build with, shared
// through git like the rest. A template only seeds a new block, and nothing
// at build or ship reads _templates/, so a template can change freely where a
// kind can't (E3, E8). Spec K4-K8.

import { copyFile, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Env } from '../env/index.ts'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, isRecord, readJson, writeJson } from '../files.ts'
import { commitPaths, unstagePaths } from '../git/index.ts'
import { isValidName, packageName } from '../identity/index.ts'
import {
  copyBlockFiles,
  listBlockFiles,
  parseBlockManifest,
  sameBlockFiles,
} from '../library/index.ts'
import {
  pushUniverse,
  type SyncEvent,
  syncUniverse,
  type Universe,
} from '../universe/index.ts'
import type { WorkspaceBlock } from '../workspace/index.ts'

export const TEMPLATES_DIR = '_templates'
export const TEMPLATE_FILE = 'ashlar.template.json'

export interface TemplateConfig {
  // The kind a block made from it builds as, in whatever env the block gets.
  readonly kind: string
  // One line on what it is for, shown where `ash create` offers it.
  readonly description: string
}

export interface UniverseTemplate extends TemplateConfig {
  readonly source: 'universe'
  readonly name: string
  readonly dir: string
}

// A kind's built-in template has the kind's name.
export interface EnvTemplate extends TemplateConfig {
  readonly source: 'env'
  readonly name: string
}

export type Template = EnvTemplate | UniverseTemplate

export function parseTemplateConfig(
  raw: unknown,
  source: string,
): TemplateConfig {
  const bad = (why: string) => new AshError(`${source}: ${why}`)
  if (!isRecord(raw)) throw bad('expected a JSON object')
  const { kind, description } = raw
  if (typeof kind !== 'string' || kind === '') {
    throw bad('"kind" must name the kind a block made from it builds as')
  }
  if (typeof description !== 'string' || description.trim() === '') {
    throw bad('"description" must say in one line what the template is for')
  }
  return { kind, description }
}

// Every template in the universe's _templates/, sorted by name.
export async function listUniverseTemplates(
  universe: Universe,
): Promise<UniverseTemplate[]> {
  const root = join(universe.root, TEMPLATES_DIR)
  if (!(await exists(root))) return []
  const entries = await readdir(root, { withFileTypes: true })
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
  const templates: UniverseTemplate[] = []
  for (const name of names) {
    const dir = join(root, name)
    if (!isValidName(name)) {
      throw new AshError(
        `${dir}: templates are named with lowercase letters, digits, and dashes`,
      )
    }
    const file = join(dir, TEMPLATE_FILE)
    if (!(await exists(file))) {
      throw new AshError(`${dir} is not a template: it has no ${TEMPLATE_FILE}`)
    }
    const config = parseTemplateConfig(await readJson(file), file)
    templates.push({ source: 'universe', name, dir, ...config })
  }
  return templates
}

export interface TemplateChoice {
  // What `ash create` offers a new block in the env: the env's kinds, then
  // the universe's templates of a kind the env has.
  readonly offered: readonly Template[]
  // The universe's templates of a kind the env lacks.
  readonly unavailable: readonly UniverseTemplate[]
}

// Spec K6, K7. A name means one template: a universe template named like one
// of the env's kinds stops here rather than silently winning or losing.
export async function templatesFor(
  universe: Universe,
  env: Env,
): Promise<TemplateChoice> {
  const offered: Template[] = Object.entries(env.kinds).map(([name, kind]) => ({
    source: 'env',
    name,
    kind: name,
    description: kind.description,
  }))
  const unavailable: UniverseTemplate[] = []
  for (const template of await listUniverseTemplates(universe)) {
    if (Object.hasOwn(env.kinds, template.name)) {
      throw new AshError(
        `"${template.name}" is both a kind of ${env.id} and the universe's template at ${template.dir}. Rename the template's directory and commit, so ash create ${template.name} means one thing.`,
      )
    }
    if (Object.hasOwn(env.kinds, template.kind)) offered.push(template)
    else unavailable.push(template)
  }
  return { offered, unavailable }
}

export async function findTemplate(
  universe: Universe,
  env: Env,
  name: string,
): Promise<Template> {
  const { offered, unavailable } = await templatesFor(universe, env)
  const found = offered.find((t) => t.name === name)
  if (found) return found
  const other = unavailable.find((t) => t.name === name)
  if (other) {
    throw new AshError(
      `template ${name} builds as kind "${other.kind}", which ${env.id} does not have`,
    )
  }
  const known = offered.map((t) => t.name).join(', ')
  throw new AshError(
    `no template "${name}" for ${env.id}. There are: ${known}.`,
  )
}

// Copies a universe template's starter files into a new block's directory
// and returns its package.json fields, less the ones `ash create` writes.
export async function copyTemplate(
  template: UniverseTemplate,
  dir: string,
): Promise<Record<string, unknown>> {
  for (const path of await listBlockFiles(template.dir)) {
    if (path === TEMPLATE_FILE || path === 'package.json') continue
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await copyFile(join(template.dir, path), join(dir, path))
  }
  const file = join(template.dir, 'package.json')
  if (!(await exists(file))) return {}
  const raw = await readJson(file)
  if (!isRecord(raw)) throw new AshError(`${file}: expected a JSON object`)
  const { name: _name, version: _version, ashlar: _ashlar, ...fields } = raw
  return fields
}

export interface CheckTemplateNameOptions {
  readonly universe: Universe
  readonly envs: readonly Env[]
  readonly name: string
  readonly replace?: boolean
}

// Spec K6, K8: a template's name is valid, isn't any known env's kind, and is
// free unless the template is being replaced.
export async function checkTemplateName(
  opts: CheckTemplateNameOptions,
): Promise<void> {
  const { name } = opts
  if (!isValidName(name)) {
    throw new AshError(
      `"${name}" is not a valid template name. Use lowercase letters, digits, and dashes.`,
    )
  }
  const env = opts.envs.find((e) => Object.hasOwn(e.kinds, name))
  if (env) {
    throw new AshError(
      `"${name}" is a kind of ${env.id}, and ash create ${name} always means its built-in template. Name the template something else.`,
    )
  }
  const dir = join(opts.universe.root, TEMPLATES_DIR, name)
  if (!opts.replace && (await exists(dir))) {
    throw new AshError(
      `template ${name} already exists at ${dir}. Pass --replace to overwrite it.`,
    )
  }
}

export interface CreateTemplateOptions extends CheckTemplateNameOptions {
  // The workspace block it is made from.
  readonly from: WorkspaceBlock
  readonly description: string
  readonly exec: Exec
  readonly onEvent?: (event: SyncEvent) => void
}

export interface CreatedTemplate extends UniverseTemplate {
  // Unchanged when a replace would write what is already there, so there is
  // nothing to commit.
  readonly status: 'added' | 'replaced' | 'unchanged'
  readonly commit?: string
}

// Spec K8, V8. Makes a template from a workspace block, so nobody edits the
// universe by hand (L3): its block files (S6), its package.json less what
// `ash create` writes, and its kind. Commits it, in step with the universe's
// upstream. A replace swaps the whole directory, so a file the block lacks
// leaves the template too; one that would change nothing commits nothing.
export async function createTemplate(
  opts: CreateTemplateOptions,
): Promise<CreatedTemplate> {
  const { name, from, exec } = opts
  await checkTemplateName(opts)
  const description = opts.description.trim()
  if (!description) {
    throw new AshError('a template needs one line on what it is for')
  }
  const file = join(from.dir, 'package.json')
  if (!(await exists(file)))
    throw new AshError(`${from.dir} has no package.json`)
  const manifest = parseBlockManifest(await readJson(file), file, {
    name: packageName(opts.universe.config.scope, from.library, from.block),
  })
  const { kind } = manifest.ashlar
  if (!opts.envs.some((e) => Object.hasOwn(e.kinds, kind))) {
    throw new AshError(
      `${from.key} is kind "${kind}", which no env this ash knows has`,
    )
  }

  const path = join(TEMPLATES_DIR, name)
  const { universe, upstream } = await syncUniverse(opts.universe, {
    exec,
    paths: [path],
    onEvent: opts.onEvent,
  })
  // Again, since the pull may have brought the same name.
  await checkTemplateName({ ...opts, universe })
  const dir = join(universe.root, path)
  const replaced = await exists(dir)
  const created = { source: 'universe', name, dir, kind, description } as const
  const staging = await mkdtemp(join(tmpdir(), 'ashlar-template-'))
  let commit: string
  try {
    await copyBlockFiles(from.dir, staging)
    const {
      name: _name,
      version: _version,
      ashlar: _ashlar,
      ...fields
    } = manifest
    if (Object.keys(fields).length > 0) {
      await writeJson(join(staging, 'package.json'), fields)
    } else {
      await rm(join(staging, 'package.json'))
    }
    const config: TemplateConfig = { kind, description }
    await writeJson(join(staging, TEMPLATE_FILE), config)
    if (replaced && (await sameBlockFiles(staging, dir))) {
      return { ...created, status: 'unchanged' }
    }
    // Moved aside rather than deleted, so a failed commit can put it back as
    // it was, uncommitted files and all. A dot directory is never listed.
    const old = join(universe.root, TEMPLATES_DIR, `.${name}.old`)
    if (replaced) {
      await rm(old, { recursive: true, force: true })
      await rename(dir, old)
    }
    try {
      await copyBlockFiles(staging, dir)
      commit = await commitPaths(
        exec,
        universe.root,
        `${replaced ? 'Replace' : 'Add'} template ${name}`,
        [path],
      )
    } catch (error) {
      // Leave nothing behind, in the index either, so fixing the cause
      // (often git identity) and rerunning works.
      await rm(dir, { recursive: true, force: true })
      await unstagePaths(exec, universe.root, [path])
      if (replaced) await rename(old, dir)
      throw error
    }
    await rm(old, { recursive: true, force: true })
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  try {
    await pushUniverse(universe, { exec, upstream, onEvent: opts.onEvent })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AshError(
      `${replaced ? 'replaced' : 'created'} template ${name} as commit ${commit.slice(0, 7)}, but ${reason}\nBring the universe at ${universe.root} up to date (git pull --rebase, then git push).`,
      { cause: error },
    )
  }
  return { ...created, status: replaced ? 'replaced' : 'added', commit }
}
