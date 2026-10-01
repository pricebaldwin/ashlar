import { describe, expect, it } from 'vitest'
import type { BlockVersion } from '../../library/index.ts'
import type { UniverseConfig } from '../../universe/index.ts'
import {
  type Env,
  envForVersion,
  findEnv,
  findKind,
  resolveEnv,
} from '../index.ts'

const universe: UniverseConfig = {
  scope: '@acme',
  registries: { '@acme': 'https://registry.example.com/' },
  env: 'universe-env@1.0.0',
  publish: 'on-ship',
}

function version(
  ashlar: BlockVersion['manifest']['ashlar'],
  libraryEnv?: string,
): BlockVersion {
  return {
    library: {
      name: 'ui',
      dir: '/u/ui',
      config: libraryEnv ? { env: libraryEnv } : {},
    },
    block: 'button',
    version: '1.0.0',
    dir: '/u/ui/button/1.0.0',
    manifest: { name: '@acme/ui.button', version: '1.0.0', ashlar },
  }
}

describe('resolveEnv', () => {
  it('prefers the block, then the library, then the universe', () => {
    expect(resolveEnv({ block: 'b', library: 'l', universe: 'u' })).toBe('b')
    expect(resolveEnv({ library: 'l', universe: 'u' })).toBe('l')
    expect(resolveEnv({ universe: 'u' })).toBe('u')
  })
})

describe('envForVersion', () => {
  it('uses the env a shipped version recorded, whatever the defaults say now', () => {
    const v = version(
      { kind: 'node', env: 'block-env@1', builtWith: 'old-env@0.9.0' },
      'lib-env@1',
    )
    expect(envForVersion(v, universe)).toBe('old-env@0.9.0')
  })

  it('resolves like a new version when nothing was recorded', () => {
    expect(
      envForVersion(version({ kind: 'node' }, 'lib-env@1'), universe),
    ).toBe('lib-env@1')
    expect(envForVersion(version({ kind: 'node' }), universe)).toBe(
      'universe-env@1.0.0',
    )
  })
})

describe('findEnv and findKind', () => {
  const env: Env = {
    id: 'e@1.0.0',
    kinds: { node: { build: [], test: [], template: () => ({}) } },
  }

  it('finds what exists', () => {
    expect(findKind(findEnv([env], 'e@1.0.0'), 'node').build).toEqual([])
  })

  it('lists what this ash knows when an env is missing', () => {
    expect(() => findEnv([env], 'e@2.0.0')).toThrow('This ash knows: e@1.0.0.')
  })

  it('lists the kinds when a kind is missing', () => {
    expect(() => findKind(env, 'react-client')).toThrow('It has: node.')
  })
})
