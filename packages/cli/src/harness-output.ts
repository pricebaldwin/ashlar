// What ash init and ash install say about the app's links to the harness.
// Not a command module itself.

import type { AppLinks } from '@ashlar/core'
import type { AshContext } from './context.ts'
import { write } from './expected.ts'

// The app's package.json entries the harness added, removed, or left alone,
// and, when it changed, that the app's own install comes next.
export function reportAppLinks(ctx: AshContext, app?: AppLinks): void {
  if (!app) return
  for (const name of app.added) write(ctx, `Linked ${name} into package.json`)
  for (const name of app.removed) {
    write(ctx, `Unlinked ${name} from package.json`)
  }
  for (const name of app.kept) {
    write(
      ctx,
      `Left ${name} in package.json as it is: the app depends on it some other way`,
    )
  }
  if (app.added.length + app.removed.length > 0) {
    write(ctx, 'Next: pnpm install, so the app sees the change')
  }
}
