// Update: brings workspace blocks onto their blocks' newest versions in the
// universe. A block unchanged since its base just moves; a changed one is
// merged three ways onto the newest version (S5), the way ship would, but
// nothing ships. A merge that conflicts writes markers into the block and
// records it as merging, and ship refuses it until they are gone. Pulls the
// universe from its upstream first, but never commits or pushes. Spec
// section 7 (update), S5, W6, V8.

import { join } from 'node:path'
import { AshError } from '../errors.ts'
import type { Exec } from '../exec/index.ts'
import { exists } from '../files.ts'
import { loadGraph, newestVersion } from '../graph/index.ts'
import { type BlockRef, formatBlockRef } from '../identity/index.ts'
import { sameBlockFiles } from '../library/index.ts'
import { conflictsLeft, mergeBlock, writeMerge } from '../merge/index.ts'
import { selectBlocks } from '../ship/index.ts'
import {
  type SyncEvent,
  syncUniverse,
  type Universe,
} from '../universe/index.ts'
import {
  listWorkspaceBlocks,
  recordBases,
  recordMerging,
  type Workspace,
} from '../workspace/index.ts'

export type UpdateOutcome =
  // No base: it has never shipped, so there is nothing newer.
  | { readonly key: string; readonly type: 'new' }
  | { readonly key: string; readonly type: 'current'; readonly version: string }
  // On the newest version now: moved there as it was when unchanged since
  // its base, or with the workspace's change merged onto it.
  | {
      readonly key: string
      readonly type: 'moved' | 'merged'
      readonly from: string
      readonly to: string
    }
  | {
      readonly key: string
      readonly type: 'conflicted'
      readonly from: string
      readonly to: string
      readonly files: readonly string[]
    }
  // Conflicts from an earlier merge are still there, so nothing changed.
  | {
      readonly key: string
      readonly type: 'unresolved'
      readonly onto: string
      readonly files: readonly string[]
    }

export interface UpdateOptions {
  readonly workspace: Workspace
  readonly universe: Universe
  readonly exec: Exec
  readonly select?: readonly BlockRef[]
  readonly onEvent?: (event: SyncEvent) => void
}

export interface UpdateResult {
  readonly outcomes: readonly UpdateOutcome[]
  readonly workspace: Workspace
}

export async function updateBlocks(opts: UpdateOptions): Promise<UpdateResult> {
  const { exec } = opts
  for (const ref of opts.select ?? []) {
    if (ref.type === 'block' && ref.version) {
      throw new AshError(
        `"${formatBlockRef(ref)}": update moves blocks to their newest version, so leave off @${ref.version}`,
      )
    }
  }
  const chosen = selectBlocks(
    await listWorkspaceBlocks(opts.workspace),
    opts.select,
  )
  const { universe } = await syncUniverse(opts.universe, {
    exec,
    paths: [...new Set(chosen.map((b) => b.library))],
    onEvent: opts.onEvent,
  })
  const graph = await loadGraph(universe)
  let workspace = opts.workspace
  const outcomes: UpdateOutcome[] = []
  for (const b of chosen) {
    const { key } = b
    const merging = workspace.config.merging[key]
    if (merging) {
      const files = await conflictsLeft(b.dir, { key, ...merging })
      if (files.length > 0) {
        outcomes.push({ key, type: 'unresolved', onto: merging.onto, files })
        continue
      }
      workspace = await recordMerging(workspace, { [key]: undefined })
    }
    const base = workspace.config.bases[key]
    if (base === undefined) {
      outcomes.push({ key, type: 'new' })
      continue
    }
    const newest = newestVersion(graph, key)
    if (!newest || newest.version === base) {
      outcomes.push({ key, type: 'current', version: base })
      continue
    }
    const baseDir = join(universe.root, b.library, b.block, base)
    if (!(await exists(baseDir))) {
      throw new AshError(
        `${key}'s base ${base} is not in the universe at ${baseDir}`,
      )
    }
    const changed = !(await sameBlockFiles(b.dir, baseDir))
    const result = await mergeBlock({
      key,
      base: { dir: baseDir, version: base },
      ours: b.dir,
      theirs: { dir: newest.dir, version: newest.version },
      exec,
    })
    await writeMerge(result, b.dir)
    workspace = await recordBases(workspace, { [key]: newest.version })
    const step = { key, from: base, to: newest.version }
    if (result.conflicts.length === 0) {
      outcomes.push({ ...step, type: changed ? 'merged' : 'moved' })
      continue
    }
    workspace = await recordMerging(workspace, {
      [key]: { from: base, onto: newest.version, files: result.conflicts },
    })
    outcomes.push({ ...step, type: 'conflicted', files: result.conflicts })
  }
  return { outcomes, workspace }
}
