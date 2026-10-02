// The three-way merge of a block: the workspace's change, made on its base
// version, merged onto the block's newest version (the tip). Text files merge
// with `git merge-file`, which needs no repository, so version directories
// stay plain git (open question 1). package.json merges field by field, and
// a binary file changed on both sides keeps the workspace's bytes, with the
// tip's beside it in a dot file, which never ships (S6). Spec S5.

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists, isRecord } from '../files.ts'
import { listBlockFiles } from '../library/index.ts'

export interface MergeOptions {
  // library.block, for the conflict markers' labels.
  readonly key: string
  readonly base: { readonly dir: string; readonly version: string }
  // The workspace block, changed since base.
  readonly ours: string
  readonly theirs: { readonly dir: string; readonly version: string }
  readonly exec: Exec
}

export interface MergeResult {
  // The merged block's files by path relative to the block. A file deleted
  // by the merge is absent.
  readonly files: ReadonlyMap<string, Buffer>
  // Paths that conflict, sorted: a text file carries conflict markers, and
  // a binary file's universe side waits in a sidecar.
  readonly conflicts: readonly string[]
  // Sidecars by path: the universe's bytes of a binary conflict, beside it.
  readonly sidecars: ReadonlyMap<string, Buffer>
}

// What the conflict markers say, so a later command can tell whether a
// conflict ash wrote is still there.
export function mergeLabels(opts: {
  readonly key: string
  readonly base: { readonly version: string }
  readonly theirs: { readonly version: string }
}) {
  return {
    ours: 'workspace',
    base: `${opts.key}@${opts.base.version} (base)`,
    theirs: `${opts.key}@${opts.theirs.version} (universe)`,
  }
}

// Where the universe's side of a binary conflict at `path` is kept.
export function sidecarPath(path: string, version: string): string {
  return join(dirname(path), `.${basename(path)}.from-${version}`)
}

export async function mergeBlock(opts: MergeOptions): Promise<MergeResult> {
  const [base, ours, theirs] = await Promise.all([
    readBlock(opts.base.dir),
    readBlock(opts.ours),
    readBlock(opts.theirs.dir),
  ])
  const paths = [
    ...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()]),
  ].sort()
  const files = new Map<string, Buffer>()
  const conflicts: string[] = []
  const sidecars = new Map<string, Buffer>()
  const work = await mkdtemp(join(tmpdir(), 'ashlar-merge-'))
  try {
    for (const path of paths) {
      const sides = {
        base: base.get(path),
        ours: ours.get(path),
        theirs: theirs.get(path),
      }
      const settled = settle(sides)
      if (settled !== CONFLICT) {
        if (settled) files.set(path, settled)
        continue
      }
      const defined = [sides.base, sides.ours, sides.theirs].filter(
        (b): b is Buffer => b !== undefined,
      )
      if (defined.some(isBinary)) {
        // Keep the workspace's bytes, or the universe's when the workspace
        // deleted it, and the universe's beside it.
        files.set(path, (sides.ours ?? sides.theirs)!)
        if (sides.ours && sides.theirs) {
          sidecars.set(sidecarPath(path, opts.theirs.version), sides.theirs)
        }
        conflicts.push(path)
        continue
      }
      const merged =
        path === 'package.json'
          ? await mergeManifest(sides, work, opts)
          : await mergeText(sides, work, opts)
      files.set(path, merged.bytes)
      if (!merged.clean) conflicts.push(path)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  return { files, conflicts, sidecars }
}

// The files of a merge's conflicts still unresolved in a block directory: a
// line of the markers ash wrote is still there, a binary conflict's sidecar
// still exists, or package.json does not parse. Deleting a file with
// conflicts resolves it as deleted.
export async function conflictsLeft(
  dir: string,
  merge: {
    readonly key: string
    readonly from: string
    readonly onto: string
    readonly files: readonly string[]
  },
): Promise<string[]> {
  const labels = mergeLabels({
    key: merge.key,
    base: { version: merge.from },
    theirs: { version: merge.onto },
  })
  const markers = new Set([
    `<<<<<<< ${labels.ours}`,
    `||||||| ${labels.base}`,
    `>>>>>>> ${labels.theirs}`,
  ])
  const left: string[] = []
  for (const path of merge.files) {
    if (await exists(join(dir, sidecarPath(path, merge.onto)))) {
      left.push(path)
      continue
    }
    let bytes: Buffer
    try {
      bytes = await readFile(join(dir, path))
    } catch {
      continue
    }
    const text = bytes.toString('utf8')
    if (
      text.split(/\r?\n/).some((line) => markers.has(line)) ||
      (path === 'package.json' && parse(bytes) === undefined)
    ) {
      left.push(path)
    }
  }
  return left
}

// Whether a merge came out exactly as a block directory's files, like the
// newest version it merged onto, so there is nothing new to ship.
export async function sameAsBlock(
  result: MergeResult,
  dir: string,
): Promise<boolean> {
  const paths = await listBlockFiles(dir)
  if (paths.join('\n') !== [...result.files.keys()].sort().join('\n')) {
    return false
  }
  for (const path of paths) {
    if (!(await readFile(join(dir, path))).equals(result.files.get(path)!)) {
      return false
    }
  }
  return true
}

// Writes a merge into a block directory: its files, its sidecars, and the
// removal of block files the merge deleted.
export async function writeMerge(
  result: MergeResult,
  dir: string,
): Promise<void> {
  for (const path of await listBlockFiles(dir)) {
    if (!result.files.has(path)) await rm(join(dir, path))
  }
  for (const [path, bytes] of [...result.files, ...result.sidecars]) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), bytes)
  }
}

interface Sides {
  readonly base?: Buffer
  readonly ours?: Buffer
  readonly theirs?: Buffer
}

const CONFLICT = Symbol('conflict')

// The result when one side left the file alone or both made it the same,
// undefined for a deletion, and CONFLICT when both changed it differently.
function settle(sides: Sides): Buffer | undefined | typeof CONFLICT {
  const { base, ours, theirs } = sides
  if (same(ours, theirs)) return ours
  if (same(base, ours)) return theirs
  if (same(base, theirs)) return ours
  return CONFLICT
}

function same(a?: Buffer, b?: Buffer): boolean {
  return a === undefined || b === undefined ? a === b : a.equals(b)
}

// How git decides a file is binary.
function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0)
}

async function mergeText(
  sides: Sides,
  work: string,
  opts: MergeOptions,
): Promise<{ readonly bytes: Buffer; readonly clean: boolean }> {
  const empty = Buffer.alloc(0)
  await writeFile(join(work, 'ours'), sides.ours ?? empty)
  await writeFile(join(work, 'base'), sides.base ?? empty)
  await writeFile(join(work, 'theirs'), sides.theirs ?? empty)
  const labels = mergeLabels(opts)
  // In place rather than -p: the result stays bytes, whatever the encoding.
  // The style is explicit so the user's merge.conflictStyle can't change
  // what the markers look like; zdiff3 would need git 2.35.
  const result = await opts.exec(
    'git',
    [
      'merge-file',
      '-q',
      '--diff3',
      '-L',
      labels.ours,
      '-L',
      labels.base,
      '-L',
      labels.theirs,
      'ours',
      'base',
      'theirs',
    ],
    { cwd: work },
  )
  if (result.code < 0 || result.code > 127) {
    throw new AshError(
      `git merge-file could not merge ${opts.key}\n${result.stderr.trim()}`,
    )
  }
  return {
    bytes: await readFile(join(work, 'ours')),
    clean: result.code === 0,
  }
}

// package.json, field by field. Each side first takes the tip's name,
// version, and builtWith, which differ by design and are ship's to set, so
// only real changes meet. A clean merge is written the way ship writes a
// manifest; a conflict shows the fields as text, with markers.
async function mergeManifest(
  sides: Sides,
  work: string,
  opts: MergeOptions,
): Promise<{ readonly bytes: Buffer; readonly clean: boolean }> {
  const parsed = {
    base: parse(sides.base),
    ours: parse(sides.ours),
    theirs: parse(sides.theirs),
  }
  if (!parsed.base || !parsed.ours || !parsed.theirs) {
    return mergeText(sides, work, opts)
  }
  const tip = parsed.theirs
  const normal = {
    base: normalize(parsed.base, tip),
    ours: normalize(parsed.ours, tip),
    theirs: normalize(tip, tip),
  }
  const merged = mergeValue(normal.base, normal.ours, normal.theirs)
  if (merged !== CONFLICT) return { bytes: json(merged), clean: true }
  const text = await mergeText(
    {
      base: json(normal.base),
      ours: json(normal.ours),
      theirs: json(normal.theirs),
    },
    work,
    opts,
  )
  // A line merge can succeed where fields conflict, like two changes to
  // different entries of one array. Keep it only if it is still JSON.
  return text.clean && parse(text.bytes) === undefined
    ? { bytes: text.bytes, clean: false }
    : text
}

function parse(bytes?: Buffer): Record<string, unknown> | undefined {
  if (!bytes) return undefined
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'))
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
}

function normalize(
  manifest: Record<string, unknown>,
  tip: Record<string, unknown>,
): Record<string, unknown> {
  const { name: _name, version: _version, ashlar, ...rest } = manifest
  const builtWith = isRecord(tip.ashlar) ? tip.ashlar.builtWith : undefined
  let settings = ashlar
  if (isRecord(ashlar)) {
    const { builtWith: _builtWith, ...others } = ashlar
    settings = builtWith === undefined ? others : { ...others, builtWith }
  }
  return {
    name: tip.name,
    version: tip.version,
    ...rest,
    ...(settings === undefined ? {} : { ashlar: settings }),
  }
}

// One JSON value, three ways. Objects merge key by key, in the tip's order
// with the workspace's new keys after, so a merge that comes out the same as
// the tip is written byte for byte as the tip. Anything else changed on both
// sides differently, arrays included, is a conflict.
function mergeValue(
  base: unknown,
  ours: unknown,
  theirs: unknown,
): unknown | typeof CONFLICT {
  if (equal(ours, theirs)) return theirs
  if (equal(base, ours)) return theirs
  if (equal(base, theirs)) return ours
  if (!isRecord(ours) || !isRecord(theirs)) return CONFLICT
  const old = isRecord(base) ? base : {}
  const keys = [
    ...Object.keys(theirs),
    ...Object.keys(ours).filter((k) => !(k in theirs)),
  ]
  const merged: Record<string, unknown> = {}
  for (const key of keys) {
    const value = mergeValue(old[key], ours[key], theirs[key])
    if (value === CONFLICT) return CONFLICT
    if (value !== undefined) merged[key] = value
  }
  return merged
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => equal(x, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => k in b && equal(a[k], b[k]))
    )
  }
  return false
}

async function readBlock(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  for (const path of await listBlockFiles(dir)) {
    files.set(path, await readFile(join(dir, path)))
  }
  return files
}
