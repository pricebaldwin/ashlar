import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type BlockVersion,
  createStage,
  findKind,
  listBlockFiles,
  listLibraries,
  listVersions,
  packTask,
  planPublish,
  realExec,
  removeStage,
  runIsolated,
  runPublish,
  type Stage,
  serveStage,
  type Task,
  type Universe,
  universeRegistry,
  versionLabel,
} from '@ashlar/core'
import { makeUniverse, writeVersion } from '@ashlar/core/testing'
import { ENV_DEFAULT_ID, envDefault } from '@ashlar/env-default'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  startRegistry,
  TEST_SCOPE,
  type TestRegistry,
} from '../test-registry.ts'

// Spec open question 19, for real: env-default's node kind installs, with
// pnpm, versions a ship has verified but not published, through the
// loopback registry core serves for the universe's scope.

const name = (block: string) => `${TEST_SCOPE}/stage.${block}`

// A node block whose src/index.ts and test are given, pinning `pins`.
async function write(
  universe: Universe,
  label: string,
  pins: Record<string, string>,
  source: string,
  test: string,
): Promise<void> {
  const [block, version] = label.split('@')
  await writeVersion(universe, 'stage', block!, version!, {
    manifest: {
      dependencies: Object.fromEntries(
        Object.entries(pins).map(([b, v]) => [name(b), v]),
      ),
    },
    files: {
      'src/index.ts': source,
      'src/__tests__/index.test.ts': `import { expect, it } from 'vitest'\n${test}\n`,
    },
  })
}

async function versions(universe: Universe) {
  const all = await listVersions(universe, await listLibraries(universe))
  return new Map(all.map((v) => [versionLabel(v), v]))
}

async function publishAll(universe: Universe): Promise<void> {
  const registry = universeRegistry(universe, realExec)
  const envs = [envDefault]
  const plan = await planPublish({ universe, registry, envs })
  await runPublish(plan, { universe, envs, exec: realExec, onEvent: () => {} })
}

// Builds and tests a version in isolation, the way ship verifies one, with
// its universe pins served from the stage when any of them is staged.
async function verify(
  universe: Universe,
  stage: Stage,
  version: BlockVersion,
  extra: readonly Task[] = [],
): Promise<void> {
  const kind = findKind(envDefault, 'node')
  const served = await serveStage({
    stage,
    scope: TEST_SCOPE,
    manifest: version.manifest,
    registry: universeRegistry(universe, realExec),
  })
  try {
    await runIsolated([...kind.build, ...kind.test, ...extra], {
      block: version,
      envId: ENV_DEFAULT_ID,
      registries: served
        ? { ...universe.config.registries, [TEST_SCOPE]: served.url }
        : universe.config.registries,
      exec: realExec,
      onEvent: () => {},
    })
  } finally {
    await served?.close()
  }
}

describe('staged installs against a registry', () => {
  let registry: TestRegistry
  beforeAll(async () => {
    registry = await startRegistry()
  }, 60_000)
  afterAll(() => registry?.close())

  it('builds a chain against versions not published yet', async () => {
    const universe = await makeUniverse({
      scope: TEST_SCOPE,
      registry: registry.url,
      env: ENV_DEFAULT_ID,
      libraries: ['stage'],
    })
    const reexport = (block: string) => `export { v } from '${name(block)}'\n`
    const expectV = (v: string) =>
      `import { v } from '../index.ts'\nit('has ${v}', () => {\n  expect(v).toBe('${v}')\n})`

    // Published before the ship: a@1.0.0, and e@1.0.0 pinning it.
    await write(
      universe,
      'a@1.0.0',
      {},
      "export const v: string = 'a-1.0.0'\n",
      expectV('a-1.0.0'),
    )
    await write(
      universe,
      'e@1.0.0',
      { a: '1.0.0' },
      reexport('a'),
      expectV('a-1.0.0'),
    )
    await publishAll(universe)

    // Made by the ship: a@1.0.1, b pinning it, c pinning b, and d needing
    // both a@1.0.1 (through b) and the published a@1.0.0 (through e).
    await write(
      universe,
      'a@1.0.1',
      {},
      "export const v: string = 'a-1.0.1'\n",
      expectV('a-1.0.1'),
    )
    await write(
      universe,
      'b@1.0.1',
      { a: '1.0.1' },
      reexport('a'),
      expectV('a-1.0.1'),
    )
    await write(
      universe,
      'c@1.0.1',
      { b: '1.0.1' },
      reexport('b'),
      expectV('a-1.0.1'),
    )
    await write(
      universe,
      'd@1.0.1',
      { b: '1.0.1', e: '1.0.0' },
      `import { v as b } from '${name('b')}'\nimport { v as e } from '${name('e')}'\nexport const both: string[] = [b, e]\n`,
      "import { both } from '../index.ts'\nit('gets each a', () => {\n  expect(both).toEqual(['a-1.0.1', 'a-1.0.0'])\n})",
    )
    // Imports a without declaring it, which U2 forbids.
    await write(
      universe,
      'u@1.0.1',
      { b: '1.0.1' },
      reexport('a'),
      expectV('a-1.0.1'),
    )

    const all = await versions(universe)
    const at = (label: string) => all.get(name(label))!
    const stage = await createStage()
    try {
      // Without the stage, b@1.0.1 is nowhere to install from.
      await expect(verify(universe, stage, at('c@1.0.1'))).rejects.toThrow(
        'install failed',
      )

      await verify(universe, stage, at('a@1.0.1'), [packTask(stage)])
      await verify(universe, stage, at('b@1.0.1'), [packTask(stage)])
      const ci = process.env.CI
      process.env.CI = 'true'
      try {
        await verify(universe, stage, at('c@1.0.1'))
      } finally {
        if (ci === undefined) delete process.env.CI
        else process.env.CI = ci
      }
      await verify(universe, stage, at('d@1.0.1'))
      await expect(verify(universe, stage, at('u@1.0.1'))).rejects.toThrow(
        'compile failed',
      )
    } finally {
      await removeStage(stage)
    }

    // Nothing reached the registry, and no version directory changed.
    const npm = universeRegistry(universe, realExec)
    expect([...(await npm.info(name('a'))).versions]).toEqual(['1.0.0'])
    expect([...(await npm.info(name('b'))).versions]).toEqual([])
    for (const v of all.values()) {
      expect(await listBlockFiles(v.dir)).toEqual([
        'package.json',
        'src/__tests__/index.test.ts',
        'src/index.ts',
      ])
    }

    // Once published, c builds from the registry alone.
    await rm(join(universe.root, 'stage', 'u'), { recursive: true })
    await publishAll(universe)
    const fresh = await createStage()
    try {
      await verify(
        universe,
        fresh,
        (await versions(universe)).get(name('c@1.0.1'))!,
      )
    } finally {
      await removeStage(fresh)
    }
  }, 600_000)
})
