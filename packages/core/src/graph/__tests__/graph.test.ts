import { describe, expect, it } from 'vitest'
import { type BlockVersion, versionLabel } from '../../library/index.ts'
import { makeUniverse, writeVersion } from '../../testing.ts'
import type { Universe } from '../../universe/index.ts'
import {
  cascadeOf,
  dependentsOf,
  type Graph,
  loadGraph,
  newestVersion,
  pinsOf,
  viewBlock,
} from '../index.ts'

// Writes versions as "library.block@version", each pinning the listed
// labels as dependencies.
async function universeOf(
  versions: Record<string, readonly string[]>,
): Promise<Universe> {
  const libraries = new Set(
    Object.keys(versions).map((label) => label.split('.')[0]!),
  )
  const universe = await makeUniverse({ libraries: [...libraries] })
  for (const [label, pins] of Object.entries(versions)) {
    const [key, version] = label.split('@')
    const [library, block] = key!.split('.')
    await writeVersion(universe, library!, block!, version!, {
      manifest: {
        dependencies: Object.fromEntries(
          pins.map((pin) => {
            const [name, spec] = pin.split('@')
            return [`@test/${name}`, spec]
          }),
        ),
      },
    })
  }
  return universe
}

const labels = (versions: readonly BlockVersion[]) => versions.map(versionLabel)

function cascade(graph: Graph, ...replaced: string[]) {
  const { cascaded, stayPut } = cascadeOf(
    graph,
    replaced.map((r) => `@test/${r}`),
  )
  return { cascaded: labels(cascaded), stayPut: labels(stayPut) }
}

describe('the graph', () => {
  it('orders versions by semver and finds the newest stable one', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.9.0': [],
        'ui.button@1.10.0': [],
        'ui.button@1.11.0-beta.1': [],
        'ui.badge@0.1.0-rc.1': [],
      }),
    )
    expect(graph.blocks.get('ui.button')!.map((v) => v.version)).toEqual([
      '1.9.0',
      '1.10.0',
      '1.11.0-beta.1',
    ])
    expect(newestVersion(graph, 'ui.button')?.version).toBe('1.10.0')
    expect(newestVersion(graph, 'ui.badge')).toBeUndefined()
    expect(newestVersion(graph, 'ui.nothing')).toBeUndefined()
  })

  it('reads pins from every field, marking those on universe blocks', () => {
    const pins = pinsOf('@test', {
      name: '@test/ui.card',
      version: '1.0.0',
      dependencies: { '@test/ui.button': '1.0.0', zod: '^4.0.0' },
      peerDependencies: { react: '^19.0.0' },
      devDependencies: { '@test/data.fixtures': '0.2.0' },
      ashlar: { kind: 'node' },
    })
    expect(pins).toEqual([
      {
        name: '@test/ui.button',
        spec: '1.0.0',
        field: 'dependencies',
        key: 'ui.button',
      },
      { name: 'zod', spec: '^4.0.0', field: 'dependencies' },
      { name: 'react', spec: '^19.0.0', field: 'peerDependencies' },
      {
        name: '@test/data.fixtures',
        spec: '0.2.0',
        field: 'devDependencies',
        key: 'data.fixtures',
      },
    ])
  })

  it('answers what depends on a version, across libraries and fields', async () => {
    const universe = await universeOf({
      'ui.button@1.0.0': [],
      'ui.button@1.0.1': [],
      'ui.card@1.0.0': ['ui.button@1.0.0'],
      'app.page@1.0.0': ['ui.button@1.0.0'],
      'app.page@1.0.1': ['ui.button@1.0.1'],
    })
    await writeVersion(universe, 'app', 'tests', '1.0.0', {
      manifest: {
        dependencies: { '@test/ui.button': '1.0.0' },
        devDependencies: { '@test/ui.button': '1.0.0' },
      },
    })
    const graph = await loadGraph(universe)
    expect(labels(dependentsOf(graph, '@test/ui.button@1.0.0'))).toEqual([
      '@test/app.page@1.0.0',
      '@test/app.tests@1.0.0',
      '@test/ui.card@1.0.0',
    ])
    expect(labels(dependentsOf(graph, '@test/ui.card@1.0.0'))).toEqual([])
  })
})

describe('cascadeOf', () => {
  it('follows a chain across libraries', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.card@1.0.0': ['ui.button@1.0.0'],
        'app.page@1.0.0': ['ui.card@1.0.0'],
        'app.site@2.0.0': ['app.page@1.0.0'],
      }),
    )
    expect(cascade(graph, 'ui.button@1.0.0')).toEqual({
      cascaded: [
        '@test/app.page@1.0.0',
        '@test/app.site@2.0.0',
        '@test/ui.card@1.0.0',
      ],
      stayPut: [],
    })
  })

  it('reaches a block once through a diamond', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.card@1.0.0': ['ui.button@1.0.0'],
        'ui.badge@1.0.0': ['ui.button@1.0.0'],
        'ui.page@1.0.0': ['ui.card@1.0.0', 'ui.badge@1.0.0'],
      }),
    )
    expect(cascade(graph, 'ui.button@1.0.0').cascaded).toEqual([
      '@test/ui.badge@1.0.0',
      '@test/ui.card@1.0.0',
      '@test/ui.page@1.0.0',
    ])
  })

  it('moves only newest versions, and names those pinned to an older one', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.button@1.1.0': [],
        // Pinned to an older button on purpose: stays put.
        'ui.card@1.0.0': ['ui.button@1.0.0'],
        // Its newest version no longer pins button.
        'ui.badge@1.0.0': ['ui.button@1.1.0'],
        'ui.badge@2.0.0': [],
        // Only a prerelease, so it has no newest version to move.
        'ui.chip@0.1.0-rc.1': ['ui.button@1.1.0'],
        'ui.page@1.0.0': ['ui.button@1.1.0'],
      }),
    )
    expect(cascade(graph, 'ui.button@1.1.0')).toEqual({
      cascaded: ['@test/ui.page@1.0.0'],
      stayPut: ['@test/ui.card@1.0.0'],
    })
  })

  it('names a block pinned to an older version of a cascaded one', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.card@1.0.0': [],
        'ui.card@1.1.0': ['ui.button@1.0.0'],
        'ui.page@1.0.0': ['ui.card@1.0.0'],
      }),
    )
    expect(cascade(graph, 'ui.button@1.0.0')).toEqual({
      cascaded: ['@test/ui.card@1.1.0'],
      stayPut: ['@test/ui.page@1.0.0'],
    })
  })

  it('leaves out blocks the ship changes itself', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.card@1.0.0': ['ui.button@1.0.0'],
        'ui.page@1.0.0': ['ui.card@1.0.0'],
      }),
    )
    expect(cascade(graph, 'ui.button@1.0.0', 'ui.card@1.0.0').cascaded).toEqual(
      ['@test/ui.page@1.0.0'],
    )
  })

  it('ends on a cycle written by hand', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.a@1.0.0': ['ui.b@1.0.0'],
        'ui.b@1.0.0': ['ui.a@1.0.0'],
      }),
    )
    expect(cascade(graph, 'ui.a@1.0.0').cascaded).toEqual(['@test/ui.b@1.0.0'])
  })

  it('finds nothing to move for a version nothing pins', async () => {
    const graph = await loadGraph(
      await universeOf({ 'ui.button@1.0.0': [], 'ui.card@1.0.0': [] }),
    )
    expect(cascade(graph, 'ui.button@1.0.0')).toEqual({
      cascaded: [],
      stayPut: [],
    })
  })
})

describe('viewBlock', () => {
  it('shows the newest version both ways, with its cascade', async () => {
    const universe = await universeOf({
      'ui.button@1.0.0': [],
      'ui.button@1.0.1': [],
      'ui.card@1.0.0': ['ui.button@1.0.1'],
    })
    await writeVersion(universe, 'ui', 'tests', '1.0.0', {
      manifest: { devDependencies: { '@test/ui.button': '1.0.1' } },
    })
    const view = viewBlock(await loadGraph(universe), 'ui.button')
    expect(view.version.version).toBe('1.0.1')
    expect(
      view.pinnedBy.map((p) => [versionLabel(p.version), p.field]),
    ).toEqual([
      ['@test/ui.card@1.0.0', 'dependencies'],
      ['@test/ui.tests@1.0.0', 'devDependencies'],
    ])
    expect(labels(view.cascade!.cascaded)).toEqual([
      '@test/ui.card@1.0.0',
      '@test/ui.tests@1.0.0',
    ])
  })

  it('has no cascade for an older version, and falls back to a prerelease', async () => {
    const graph = await loadGraph(
      await universeOf({
        'ui.button@1.0.0': [],
        'ui.button@1.0.1': [],
        'ui.chip@0.1.0-rc.1': [],
      }),
    )
    expect(viewBlock(graph, 'ui.button', '1.0.0').cascade).toBeUndefined()
    const chip = viewBlock(graph, 'ui.chip')
    expect(chip.version.version).toBe('0.1.0-rc.1')
    expect(chip.newest).toBeUndefined()
    expect(chip.cascade).toBeUndefined()
    expect(() => viewBlock(graph, 'ui.button', '9.0.0')).toThrow(
      'ui.button has no version 9.0.0. It has 1.0.0, 1.0.1.',
    )
    expect(() => viewBlock(graph, 'ui.nope')).toThrow(
      'ui.nope is not in the universe',
    )
  })
})
