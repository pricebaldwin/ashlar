// The dependency graph of the universe: every shipped version, what it pins
// in the universe and outside it, and which versions pin it. Built from the
// universe alone (G2), so it is deterministic and answers both ways (G3, G4).
// Also says which version of a block is its newest, and which dependents a
// ship moves (S3, S5). Third-party entries are the specs blocks declare:
// version directories hold no lockfile, so resolved versions wait (G3).
// Spec G1-G4, S3, S5.

import { compare, prerelease } from 'semver'
import { AshError } from '../errors.ts'
import { blockKey } from '../identity/index.ts'
import {
  type BlockManifest,
  type BlockVersion,
  listLibraries,
  listVersions,
  versionLabel,
} from '../library/index.ts'
import type { Universe } from '../universe/index.ts'

export type DependencyField =
  'dependencies' | 'peerDependencies' | 'devDependencies'

const FIELDS: readonly DependencyField[] = [
  'dependencies',
  'peerDependencies',
  'devDependencies',
]

export interface Pin {
  readonly name: string
  // An exact version for a block in the universe (D3); as written otherwise.
  readonly spec: string
  readonly field: DependencyField
  // library.block, when the pin is on a block in this universe.
  readonly key?: string
}

export interface Graph {
  readonly scope: string
  // Every version by label, @scope/library.block@version.
  readonly versions: ReadonlyMap<string, BlockVersion>
  // Each block's versions by library.block, lowest first by semver.
  readonly blocks: ReadonlyMap<string, readonly BlockVersion[]>
  // A version's label to the versions that pin it, sorted by label.
  readonly pinnedBy: ReadonlyMap<string, readonly BlockVersion[]>
}

export function versionKey(v: BlockVersion): string {
  return blockKey(v.library.name, v.block)
}

// Every dependency a manifest declares, in field order, each marked when it
// is on a block in the universe with this scope.
export function pinsOf(scope: string, manifest: BlockManifest): Pin[] {
  const prefix = `${scope}/`
  return FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {}).map(([name, spec]) =>
      name.startsWith(prefix)
        ? { name, spec, field, key: name.slice(prefix.length) }
        : { name, spec, field },
    ),
  )
}

export function buildGraph(
  scope: string,
  versions: readonly BlockVersion[],
): Graph {
  const byLabel = new Map<string, BlockVersion>()
  const blocks = new Map<string, BlockVersion[]>()
  for (const v of versions) {
    byLabel.set(versionLabel(v), v)
    const key = versionKey(v)
    blocks.set(key, [...(blocks.get(key) ?? []), v])
  }
  for (const list of blocks.values()) {
    list.sort((a, b) => compare(a.version, b.version))
  }

  const pinnedBy = new Map<string, BlockVersion[]>()
  for (const v of versions) {
    for (const pin of pinsOf(scope, v.manifest)) {
      if (pin.key === undefined) continue
      const label = `${pin.name}@${pin.spec}`
      const list = pinnedBy.get(label) ?? []
      // A pin in two fields is still one dependent.
      if (!list.includes(v)) list.push(v)
      pinnedBy.set(label, list)
    }
  }
  for (const list of pinnedBy.values()) {
    list.sort((a, b) => versionLabel(a).localeCompare(versionLabel(b)))
  }
  return { scope, versions: byLabel, blocks, pinnedBy }
}

export async function loadGraph(universe: Universe): Promise<Graph> {
  return buildGraph(
    universe.config.scope,
    await listVersions(universe, await listLibraries(universe)),
  )
}

// A block's newest version: the highest by semver, leaving out prereleases,
// so a change never lands on top of one and quietly releases it (S5).
// Undefined for a block with no stable version.
export function newestVersion(
  graph: Graph,
  key: string,
): BlockVersion | undefined {
  const stable = (graph.blocks.get(key) ?? []).filter(
    (v) => !prerelease(v.version),
  )
  return stable.at(-1)
}

// The versions that pin this one, at any version of theirs (G4).
export function dependentsOf(graph: Graph, label: string): BlockVersion[] {
  return [...(graph.pinnedBy.get(label) ?? [])]
}

export interface Cascade {
  // Newest versions that get a new version, because each pins a version
  // being replaced or one of these (S3). Sorted by label.
  readonly cascaded: readonly BlockVersion[]
  // Newest versions left where they are: each pins an older version of a
  // block in the changeset, not the one being replaced. Sorted by label.
  readonly stayPut: readonly BlockVersion[]
}

// Spec S3. Given the labels of the newest versions a ship replaces, finds
// every block whose newest version pins one of them, then every block whose
// newest version pins one of those, until none are left. A block appears
// once however many paths reach it, and a cycle written by hand ends.
export function cascadeOf(graph: Graph, replaced: Iterable<string>): Cascade {
  const queue = [...replaced]
  const moving = new Set<string>()
  for (const label of queue) {
    const v = graph.versions.get(label)
    if (v) moving.add(versionKey(v))
  }
  const cascaded: BlockVersion[] = []
  while (queue.length > 0) {
    for (const dependent of dependentsOf(graph, queue.shift()!)) {
      const key = versionKey(dependent)
      if (moving.has(key) || newestVersion(graph, key) !== dependent) continue
      moving.add(key)
      cascaded.push(dependent)
      queue.push(versionLabel(dependent))
    }
  }

  const stayPut: BlockVersion[] = []
  for (const key of [...graph.blocks.keys()].sort()) {
    if (moving.has(key)) continue
    const newest = newestVersion(graph, key)
    if (!newest) continue
    const pins = pinsOf(graph.scope, newest.manifest)
    if (pins.some((pin) => pin.key !== undefined && moving.has(pin.key))) {
      stayPut.push(newest)
    }
  }
  const byLabel = (a: BlockVersion, b: BlockVersion) =>
    versionLabel(a).localeCompare(versionLabel(b))
  return { cascaded: cascaded.sort(byLabel), stayPut: stayPut.sort(byLabel) }
}

export interface PinnedBy {
  readonly version: BlockVersion
  readonly field: DependencyField
}

export interface BlockView {
  readonly version: BlockVersion
  // Every version of the block, lowest first.
  readonly versions: readonly BlockVersion[]
  // Undefined when the block has only prereleases.
  readonly newest?: BlockVersion
  readonly pins: readonly Pin[]
  readonly pinnedBy: readonly PinnedBy[]
  // What a change shipped to the block would move (S3), when this is its
  // newest version.
  readonly cascade?: Cascade
}

// One block version in the graph, both ways (G4): what it pins and what pins
// it. With no version, its newest, or its highest when it has only
// prereleases.
export function viewBlock(
  graph: Graph,
  key: string,
  version?: string,
): BlockView {
  const versions = graph.blocks.get(key)
  if (!versions) throw new AshError(`${key} is not in the universe`)
  const newest = newestVersion(graph, key)
  const chosen =
    version === undefined
      ? (newest ?? versions.at(-1)!)
      : versions.find((v) => v.version === version)
  if (!chosen) {
    const list = versions.map((v) => v.version).join(', ')
    throw new AshError(`${key} has no version ${version}. It has ${list}.`)
  }
  const label = versionLabel(chosen)
  const pinnedBy = dependentsOf(graph, label).map((dependent) => ({
    version: dependent,
    field: pinsOf(graph.scope, dependent.manifest).find(
      (pin) => `${pin.name}@${pin.spec}` === label,
    )!.field,
  }))
  return {
    version: chosen,
    versions,
    newest,
    pins: pinsOf(graph.scope, chosen.manifest),
    pinnedBy,
    cascade: chosen === newest ? cascadeOf(graph, [label]) : undefined,
  }
}
