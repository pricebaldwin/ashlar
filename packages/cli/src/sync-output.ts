import type { SyncEvent } from '@ashlar/core'

// How a command reports keeping the universe in step with its upstream
// (spec V8).
export function describeSync(event: SyncEvent): string {
  const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`
  switch (event.type) {
    case 'pulled':
      return `Pulled ${commits(event.commits)} from ${event.upstream}`
    case 'unpushed':
      return `${commits(event.commits)} not on ${event.upstream} yet will be pushed too`
    case 'pushed':
      return `Pushed to ${event.upstream}`
  }
}
