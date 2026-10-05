import { updateUserConfig } from '@ashlar/core'
import { makeUniverse, tempDir, writeVersion } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

// ui.button 1.0.0, 1.0.1, and a beta; ui.card and app.page pin the newest,
// ui.badge pins the older one, and app.tests pins it as a dev dependency.
async function setUp() {
  const universe = await makeUniverse({
    scope: '@acme',
    libraries: ['ui', 'app'],
  })
  const pin = (field: string, deps: Record<string, string>) => ({
    manifest: { [field]: deps },
  })
  await writeVersion(universe, 'ui', 'button', '1.0.0')
  await writeVersion(universe, 'ui', 'button', '1.0.1', {
    manifest: {
      dependencies: { zod: '^4.0.0' },
      peerDependencies: { react: '^19.3.0' },
    },
  })
  await writeVersion(universe, 'ui', 'button', '1.1.0-beta.1')
  await writeVersion(
    universe,
    'ui',
    'card',
    '1.0.0',
    pin('dependencies', { '@acme/ui.button': '1.0.1' }),
  )
  await writeVersion(
    universe,
    'ui',
    'badge',
    '2.0.0',
    pin('dependencies', { '@acme/ui.button': '1.0.0' }),
  )
  await writeVersion(
    universe,
    'app',
    'page',
    '1.0.0',
    pin('dependencies', { '@acme/ui.card': '1.0.0' }),
  )
  await writeVersion(
    universe,
    'app',
    'tests',
    '0.1.0',
    pin('devDependencies', { '@acme/ui.button': '1.0.1' }),
  )
  await writeVersion(universe, 'app', 'chip', '0.1.0-rc.1')
  const configDir = await tempDir()
  await updateUserConfig(configDir, { universe: universe.root })
  const opts = { cwd: await tempDir(), configDir }
  return {
    universe,
    opts,
    graph: (...argv: string[]) => runAsh(['graph', ...argv], opts),
  }
}

describe('ash graph', () => {
  it('lists every block at its newest version', async () => {
    const { universe, graph } = await setUp()
    const result = await graph()
    expect(result.stderr).toBe('')
    expect(result.stdout)
      .toBe(`Blocks in the universe at ${universe.root}, each at its newest version:

  app.chip   0.1.0-rc.1 (prereleases only)
  app.page   1.0.0 (1 version)
  app.tests  0.1.0 (1 version)
  ui.badge   2.0.0 (1 version)
  ui.button  1.0.1 (3 versions)
  ui.card    1.0.0 (1 version)

See one with ash graph <library>.<block>[@version].
`)
  })

  it("lists a library's blocks", async () => {
    const { graph } = await setUp()
    const result = await graph('ui')
    expect(result.stdout).toContain(
      'Blocks in library ui, each at its newest version:\n\n  ui.badge   2.0.0',
    )
    expect(result.stdout).not.toContain('app.')
  })

  it('shows a block both ways, and what a change to it would cascade to', async () => {
    const { graph } = await setUp()
    const result = await graph('ui.button')
    expect(result.stderr).toBe('')
    expect(result.stdout)
      .toBe(`@acme/ui.button@1.0.1, the newest of 1.0.0, 1.0.1, 1.1.0-beta.1

Pins:
  zod ^4.0.0
  react ^19.3.0, peer
Pinned by:
  @acme/app.tests@0.1.0, dev
  @acme/ui.card@1.0.0

A change to ui.button would make new versions of:
  @acme/app.page@1.0.0
  @acme/app.tests@0.1.0
  @acme/ui.card@1.0.0
and leave these on the older versions they pin:
  @acme/ui.badge@2.0.0, pinning @acme/ui.button@1.0.0
`)
  })

  it('shows an older version, by short or full name, without a cascade', async () => {
    const { graph } = await setUp()
    for (const name of ['ui.button@1.0.0', '@acme/ui.button@1.0.0']) {
      const result = await graph(name)
      expect(result.stdout)
        .toBe(`@acme/ui.button@1.0.0; the newest is 1.0.1 (of 1.0.0, 1.0.1, 1.1.0-beta.1)

Pins: none
Pinned by:
  @acme/ui.badge@2.0.0
`)
    }
  })

  it("reads .block in a workspace's default library, and only there", async () => {
    const { opts, graph } = await setUp()
    await runAsh(['init', '--library', 'ui'], opts)
    const short = await graph('.button@1.0.0')
    expect(short.stdout).toBe((await graph('ui.button@1.0.0')).stdout)
    const outside = await runAsh(['graph', '.button'], {
      ...opts,
      cwd: await tempDir(),
    })
    expect(outside.exitCode).toBe(1)
    expect(outside.stderr).toContain('there is none here')
  })

  it('says when a block has only prereleases', async () => {
    const { graph } = await setUp()
    expect((await graph('app.chip')).stdout).toContain(
      '@acme/app.chip@0.1.0-rc.1; app.chip has only prereleases (0.1.0-rc.1)',
    )
  })

  it.each([
    ['ui.nope', 'ui.nope is not in the universe'],
    [
      'ui.button@2.0.0',
      'ui.button has no version 2.0.0. It has 1.0.0, 1.0.1, 1.1.0-beta.1.',
    ],
    ['nope', 'no library named "nope"'],
    ['ui/button', 'write a block as library.block'],
  ])('refuses %s', async (name, why) => {
    const { graph } = await setUp()
    const result = await graph(name)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(why)
  })

  it('says when there is nothing yet', async () => {
    const universe = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: universe.root })
    const result = await runAsh(['graph'], { cwd: await tempDir(), configDir })
    expect(result.stdout).toBe(
      `No blocks in the universe at ${universe.root} yet.\n`,
    )
  })
})
