import { describe, expect, it } from 'vitest'
import type { Env, Kind } from '../../env/index.ts'
import { testEnv } from '../../testing.ts'
import { kindPinProblem } from '../index.ts'

const base: Kind = testEnv().kinds.node!
const env: Env = {
  id: '@acme/env@1.0.0',
  kinds: {
    node: { ...base, mayPin: ['node', 'shared'] },
    shared: { ...base, mayPin: ['shared'] },
    'react-client': { ...base, mayPin: ['react-client', 'shared'] },
    free: base,
  },
}

const problem = (kind: string, pinnedKind: string) =>
  kindPinProblem({
    key: 'game.board',
    env,
    kind,
    pin: '@acme/game.server@0.0.1',
    pinnedKind,
  })

describe('kindPinProblem', () => {
  it('allows what a kind lists, and anything when it lists nothing', () => {
    expect(problem('react-client', 'shared')).toBeUndefined()
    expect(problem('react-client', 'react-client')).toBeUndefined()
    expect(problem('node', 'shared')).toBeUndefined()
    expect(problem('free', 'node')).toBeUndefined()
  })

  it('says what a kind may pin, and where to move shared code', () => {
    expect(problem('react-client', 'node')).toBe(
      'game.board (react-client) pins @acme/game.server@0.0.1, a node block. react-client blocks may pin only react-client and shared blocks (@acme/env@1.0.0). Move what both need into a shared block.',
    )
    expect(problem('shared', 'node')).toBe(
      'game.board (shared) pins @acme/game.server@0.0.1, a node block. shared blocks may pin only shared blocks (@acme/env@1.0.0).',
    )
  })
})
