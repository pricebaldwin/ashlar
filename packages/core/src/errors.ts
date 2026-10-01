// An expected failure: bad input, a missing file, a registry that said no.
// The CLI prints its message and exits 1 without a stack trace. Anything that
// is not an AshError is a bug and keeps its stack.
export class AshError extends Error {
  override name = 'AshError'
}
