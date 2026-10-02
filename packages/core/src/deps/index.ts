// Dependencies: npm packages installed into one block and inherited by its
// dependents, shared single copies via peers, exact pins within the
// universe, and semi-manual pins across universes. Also which kinds of block
// a kind may pin. Spec D1-D4, open question 13.

import { type Env, findKind } from '../env/index.ts'

// Spec open question 13. Why a block of `kind` may not pin a block of
// `pinnedKind`, or undefined when its kind allows it. Kind names are compared
// as written, across envs.
export function kindPinProblem(opts: {
  readonly key: string
  readonly env: Env
  readonly kind: string
  // name@version
  readonly pin: string
  readonly pinnedKind: string
}): string | undefined {
  const { key, env, kind, pin, pinnedKind } = opts
  const allowed = findKind(env, kind).mayPin
  if (!allowed || allowed.includes(pinnedKind)) return undefined
  const list =
    allowed.length === 1
      ? allowed[0]
      : `${allowed.slice(0, -1).join(', ')} and ${allowed.at(-1)}`
  const hint =
    kind !== 'shared' && pinnedKind !== 'shared' && allowed.includes('shared')
      ? ' Move what both need into a shared block.'
      : ''
  return `${key} (${kind}) pins ${pin}, a ${pinnedKind} block. ${kind} blocks may pin only ${list} blocks (${env.id}).${hint}`
}
