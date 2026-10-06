import { buildApplication, buildRouteMap } from '@stricli/core'
import manifest from '../package.json' with { type: 'json' }
import { addCommand } from './commands/add.ts'
import { appRunCommand } from './commands/app.ts'
import { buildBlocksCommand } from './commands/build.ts'
import { configCommand } from './commands/config.ts'
import { createCommand } from './commands/create.ts'
import { graphCommand } from './commands/graph.ts'
import { initCommand } from './commands/init.ts'
import { installCommand } from './commands/install.ts'
import { libraryCreateCommand } from './commands/library.ts'
import { publishCommand } from './commands/publish.ts'
import { setupCommand } from './commands/setup.ts'
import { shipCommand } from './commands/ship.ts'
import { storiesCommand } from './commands/stories.ts'
import {
  templateCreateCommand,
  templateListCommand,
} from './commands/template.ts'
import { testCommand } from './commands/test.ts'
import { updateCommand } from './commands/update.ts'

// The command surface from spec section 7. Each command lives in its own
// module and delegates to @ashlar/core; this file only wires them together.
// `library`, `template`, and `app` are route maps, so they can grow subcommands
// (changing a library's env, removing a template) without new top-level
// names.
const libraryRoutes = buildRouteMap({
  routes: { create: libraryCreateCommand },
  docs: { brief: 'Create libraries, the slices of a universe' },
})

const appRoutes = buildRouteMap({
  routes: { run: appRunCommand },
  docs: { brief: 'Run the app at the workspace root in a capsule, as CI does' },
})

const templateRoutes = buildRouteMap({
  routes: { list: templateListCommand, create: templateCreateCommand },
  docs: { brief: 'See and make what ash create writes new blocks from' },
})

export const routes = buildRouteMap({
  routes: {
    setup: setupCommand,
    config: configCommand,
    library: libraryRoutes,
    init: initCommand,
    template: templateRoutes,
    create: createCommand,
    add: addCommand,
    install: installCommand,
    build: buildBlocksCommand,
    app: appRoutes,
    test: testCommand,
    stories: storiesCommand,
    ship: shipCommand,
    publish: publishCommand,
    graph: graphCommand,
    update: updateCommand,
  },
  docs: { brief: 'Compose, ship, and publish blocks from your universe.' },
})

export const app = buildApplication(routes, {
  name: 'ash',
  // `ash --version`, so a CI log says which ash ran. Inlined by the build.
  versionInfo: { currentVersion: manifest.version },
  // Flags are declared camelCase and accepted as kebab-case too
  // (--dry-run for dryRun). Help shows the kebab form.
  scanner: { caseStyle: 'allow-kebab-for-camel' },
})
