import {
  blockKey,
  type BlockVersion,
  findLibrary,
  findWorkspaceRoot,
  type Graph,
  loadGraph,
  newestVersion,
  type Pin,
  parseBlockRef,
  pinsOf,
  resolveUniverse,
  resolveWorkspace,
  versionKey,
  versionLabel,
  viewBlock,
} from '@ashlar/core'
import { buildCommand } from '@stricli/core'
import type { AshContext } from '../context.ts'
import { expected, write } from '../expected.ts'

// Spec G1, G2, G4, S3. Reads the universe's local checkout, without
// fetching, like `ash create`. With no block, every block in the universe;
// with a library, its blocks; with a block, one version both ways and what a
// change to it would cascade to.
export const graphCommand = buildCommand({
  func(this: AshContext, _flags: {}, block?: string) {
    return expected(async () => {
      const universe = await resolveUniverse({
        cwd: this.cwd,
        configDir: this.configDir,
      })
      const graph = await loadGraph(universe)
      if (block === undefined) {
        listBlocks(this, graph, `the universe at ${universe.root}`)
        return
      }
      // Runs anywhere, so it reads a workspace only for .block (U8).
      const workspace =
        block.trim().startsWith('.') && (await findWorkspaceRoot(this.cwd))
          ? await resolveWorkspace({ cwd: this.cwd, universe })
          : undefined
      const ref = parseBlockRef(
        block,
        universe.config.scope,
        workspace?.config.library,
      )
      if (ref.type === 'library') {
        await findLibrary(universe, ref.library)
        listBlocks(this, graph, `library ${ref.library}`, ref.library)
        return
      }
      showBlock(this, graph, blockKey(ref.library, ref.block), ref.version)
    })
  },
  parameters: {
    positional: {
      kind: 'tuple',
      parameters: [
        {
          placeholder: 'block',
          brief:
            'library.block[@version] or .block, or a library for its blocks; every block by default',
          parse: String,
          optional: true,
        },
      ],
    },
  },
  docs: {
    brief: 'Show blocks, what they pin, and what pins them, across libraries',
  },
})

function listBlocks(
  ctx: AshContext,
  graph: Graph,
  where: string,
  library?: string,
): void {
  const keys = [...graph.blocks.keys()]
    .filter((key) => library === undefined || key.startsWith(`${library}.`))
    .sort()
  if (keys.length === 0) {
    write(ctx, `No blocks in ${where} yet.`)
    return
  }
  const width = Math.max(...keys.map((key) => key.length))
  write(ctx, `Blocks in ${where}, each at its newest version:`)
  write(ctx, '')
  for (const key of keys) {
    const versions = graph.blocks.get(key)!
    const newest = newestVersion(graph, key)
    const count = `${versions.length} ${versions.length === 1 ? 'version' : 'versions'}`
    write(
      ctx,
      `  ${key.padEnd(width)}  ${
        newest
          ? `${newest.version} (${count})`
          : `${versions.at(-1)!.version} (prereleases only)`
      }`,
    )
  }
  write(ctx, '')
  write(ctx, 'See one with ash graph <library>.<block>[@version].')
}

function showBlock(
  ctx: AshContext,
  graph: Graph,
  key: string,
  version?: string,
): void {
  const view = viewBlock(graph, key, version)
  const label = versionLabel(view.version)
  const others = view.versions.map((v) => v.version).join(', ')
  write(
    ctx,
    view.version === view.newest
      ? `${label}, the newest of ${others}`
      : view.newest
        ? `${label}; the newest is ${view.newest.version} (of ${others})`
        : `${label}; ${key} has only prereleases (${others})`,
  )
  write(ctx, '')
  section(ctx, 'Pins', view.pins.map(describePin))
  section(
    ctx,
    'Pinned by',
    view.pinnedBy.map(
      ({ version: v, field }) => `${versionLabel(v)}${fieldNote(field)}`,
    ),
  )
  if (!view.cascade) return
  const { cascaded, stayPut } = view.cascade
  const moving = new Set([key, ...cascaded.map(versionKey)])
  write(ctx, '')
  section(
    ctx,
    `A change to ${key} would make new versions of`,
    cascaded.map(versionLabel),
  )
  if (stayPut.length > 0) {
    section(
      ctx,
      'and leave these on the older versions they pin',
      stayPut.map(
        (v) => `${versionLabel(v)}, pinning ${olderPins(graph, v, moving)}`,
      ),
    )
  }
}

function section(ctx: AshContext, title: string, lines: readonly string[]) {
  if (lines.length === 0) {
    write(ctx, `${title}: none`)
    return
  }
  write(ctx, `${title}:`)
  for (const line of lines) write(ctx, `  ${line}`)
}

function describePin(pin: Pin): string {
  const what =
    pin.key === undefined
      ? `${pin.name} ${pin.spec}`
      : `${pin.name}@${pin.spec}`
  return `${what}${fieldNote(pin.field)}`
}

function fieldNote(field: Pin['field']): string {
  return field === 'peerDependencies'
    ? ', peer'
    : field === 'devDependencies'
      ? ', dev'
      : ''
}

function olderPins(
  graph: Graph,
  v: BlockVersion,
  moving: ReadonlySet<string>,
): string {
  return pinsOf(graph.scope, v.manifest)
    .filter((pin) => pin.key !== undefined && moving.has(pin.key))
    .map((pin) => `${pin.name}@${pin.spec}`)
    .join(', ')
}
