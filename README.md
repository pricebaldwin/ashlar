# Ashlar

> [!WARNING]
> Ashlar is in very early solo development and not ready for real use. Commands, flags, and the library format will change without notice, and several commands do nothing yet.

Ashlar keeps small, trusted, versioned units of code ("blocks") in one git repo, the universe, divided into libraries. You change them in disposable workspaces, ship them back with a verified build, and query them as one dependency graph.

Status: second milestone. `ash setup`, `ash config`, `ash library create`, `ash init`, `ash template list`, `ash template create`, `ash create`, `ash add`, `ash update`, `ash ship`, `ash publish`, `ash graph`, `ash test`, `ash build`, `ash app run`, `ash install`, and `ash stories` work; `ash ship --scratch` does not yet.

## Getting started from a fresh clone

### 1. Prerequisites

Node 24 or newer and pnpm. The pnpm version is pinned in `package.json` (`packageManager`), so `corepack enable` gets you the right one. From the repo root:

```
pnpm install
```

### 2. Put `ash` on your PATH (once per machine)

```
pnpm link-cli
ash --help
```

This links the repo globally (`pnpm add -g link:<repo>`), so `ash` runs `bin/ash`, which runs `packages/cli/src/bin.ts` through tsx in your current directory. There is no build step, and edits take effect on the next run.

If `pnpm link-cli` fails with `The configured global bin directory ... is not in PATH`, pnpm's global bin directory is not on your PATH yet. Run `pnpm setup` (it edits your shell rc file) or add `$PNPM_HOME/bin` to PATH yourself, then open a new shell. To remove the link: `pnpm remove -g ashlar`.

Without the link, `./bin/ash --help` from the repo root does the same thing. `pnpm ash --help` works too, but it runs from `packages/cli`, not your current directory, which matters for commands that act on the cwd. For the built binary, run `pnpm build`, then `node packages/cli/dist/bin.mjs --help`.

## Using ash

```
ash setup
```

Setup asks whether to create a new universe or clone an existing one (on a second machine, or a teammate's), then checks that git, Node 24+, npm, and pnpm are on your PATH, that git has a name and email for commits, and that npm is logged in to your registry. It records where the universe is in `~/.config/ashlar/config.json` (or under `$XDG_CONFIG_HOME`), so every other command works from any directory. Rerun it any time: it reports what is in place and asks only about what is missing. `ash config` shows the config file's path, which universe is in use, and its scope, registries, env, and publish mode; `ash config --path` prints just the path. Every question has a flag for scripts and CI:

```
ash setup --dir ~/blocks --scope @acme --registry http://localhost:4873/
ash setup --from git@github.com:acme/blocks.git --dir ~/blocks
ash library create smoke
```

(`http://localhost:4873/` is where a Verdaccio on your own machine listens by default. Use your registry's URL.)

Any npm-compatible registry works (npmjs.com, Verdaccio, GitHub Packages). Ashlar never handles credentials: it publishes through the npm CLI, so log in to the registry the way you would for npm (`npm login --registry <url>`, or a token in `~/.npmrc`). Without credentials for that exact URL, `ash publish` stops at the first block with `push failed` and npm's `ENEEDAUTH` or `E401`, and nothing after it is pushed. Rerunning after you fix it picks up where it stopped.

A new universe is a git repo with `ashlar.universe.json` and a `_scratch/` area that is never published; `ash library create smoke` adds a `smoke/` library to it. A block version lives at `<library>/<block>/<version>/` and is published as `@<scope>/<library>.<block>`. On the command line a block is `<library>.<block>`, like `smoke.hello`, or its full package name.

### Make and ship a block

Blocks are changed in a workspace, any directory outside the universe, and shipped back:

```
mkdir ~/work && cd ~/work
ash init                       # writes .ashlar/workspace.json
ash template list              # the templates you can create from, and what each is for
ash create node smoke.hello    # writes blocks/smoke/hello/ from the node template
# edit blocks/smoke/hello/src/, keeping at least one src/**/*.test.ts
ash ship                       # builds and tests in isolation, commits, publishes
```

The kind decides how a block is built and tested, and what it may use. The default env offers:

| Kind           | For                                                   | May pin                  | Compile errors                                                          | Tests                                                                   |
| -------------- | ----------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `node`         | code that runs on Node 24                             | `node`, `shared`         | none beyond TypeScript's own                                            | vitest in Node, `src/**/*.test.ts`                                      |
| `shared`       | code that runs anywhere, so any other kind can use it | `shared`                 | any Node or browser API, including `process`, `console`, timers, `URL`  | vitest in Node, `src/**/*.test.ts`                                      |
| `react-client` | React components for the browser                      | `react-client`, `shared` | any Node API, and any import of a file that is not TypeScript, like CSS | vitest in jsdom with Testing Library, `src/**/*.test.ts` or `.test.tsx` |

"May pin" is which kinds of block a block's `dependencies` and `peerDependencies` may name, so Node code never ends up in a browser bundle or in code meant to run anywhere. Ship and `ash test --isolated` refuse a pin that breaks it before building anything, and say to move what both sides need into a `shared` block. A devDependency, used only by a block's own tests, may pin any kind.

Every kind starts at `src/index.ts`, compiles with tsc to ESM and `.d.ts`, and needs at least one test.

You don't need to remember the kinds. `ash create smoke.hello` asks which template to start from, from a list with what each is for, and plain `ash create` asks for the block too. In a script or CI nothing is asked: a missing template or block is an error, and the error lists the templates. A library can set its own env; `ash template list <library>` shows that env's kinds.

A react-client block (`ash create react-client ui.greeting`) is published with `react` and `react-dom` as peer dependencies, at the range the env sets (`^19.3.0`), so an app that uses several gets one React. The env installs React for the build and tests, so a block that declares `react` or `react-dom` itself fails before anything is installed; remove it from the block's `package.json`. tsc builds the components and copies nothing else, so style them with classes (Tailwind, say), inline styles, or CSS-in-JS: a CSS import fails the build with TS2882, or, if a `declare module '*.css'` quiets tsc, with `can't import ./x.css`. A leading `"use client"` is kept as written.

`ash ship` copies each block it ships somewhere private, installs only its declared dependencies plus the env's pinned toolchain for its kind (TypeScript and vitest, plus React, jsdom, and Testing Library for react-client) with `pnpm`, compiles it, and runs its tests. Only when every block passes does it write their version directories into the universe, in one commit; a failing build or test writes nothing. A block with no tests fails. A new block's first version is 0.0.1, or 0.1.0 with `--minor` and 1.0.0 with `--major`. Name blocks or libraries to ship just those (`ash ship smoke.hello`); with none, it ships every new or changed block in the workspace. Blocks shipped together can pin each other: pin the version the other one gets (`0.0.1` for a new block, unless you pass `--minor` or `--major`), and ship verifies it first and builds the one that pins it against that build, before anything is published. The workspace then records each block's version as its base, so a second `ash ship` finds nothing to do.

When the universe's publish mode is `on-ship` (the default), ship publishes right after the commit. If publishing fails, the commit stays, and `ash publish` picks up where it stopped.

If the universe has a git upstream, `ash ship` and `ash library create` pull before they start and push their commit before anything is published. They refuse to run while the universe has uncommitted changes to its config or the libraries they touch, or has diverged from its upstream; reconcile it with git, then rerun. If ship's push is rejected, nothing is published and your workspace is left as it was: drop the commit with `git reset --keep HEAD~1` in the universe and rerun `ash ship`, which ships on top of what was pushed first. (Pulling the commit back in with `git pull --rebase` instead would collide whenever someone else shipped the same version number.) If `ash library create`'s push is rejected, run `git pull --rebase` and `git push` in the universe.

Not supported yet:

- A pin on a universe block that is not published yet. Ship refuses it before building and says to run `ash publish`.

### Name a default library

A workspace that works mostly in one library can name it, so its blocks are shorter to write:

```
ash init --library smoke     # in a new directory, or at a workspace root
ash create node .hello       # smoke.hello
ash install left-pad .hello
ash test .hello
ash ship .hello
```

A leading dot means a block of the default library wherever a command takes a block, including a block given to `ash install` as the module and `ash graph` run inside the workspace. A bare name still means a whole library (`ash add smoke`), and blocks of other libraries are written in full as before: the default only shortens names and limits nothing. The library must exist. Rerun `ash init --library <other>` to change it; no flag removes it yet, so delete `"library"` from `.ashlar/workspace.json`. Outside a workspace with a default, a leading dot is refused, with a hint.

### Blocks that depend on a change

A new version of a block replaces the one before it for everything that depends on it. So when you ship a change to `ui.button`, ship also makes a new version of every block whose newest version pins the version it replaces, and of every block pinning one of those, in any library: each is a patch from its newest version with its pins moved to the new versions, built with the same env as before. Ship verifies all of them, dependencies first and each against the new builds before anything is published, and commits them in one commit; if any dependent fails its tests, nothing is shipped. A block pinned to an older version on purpose stays where it is, and ship names it. If your workspace has a copy of a dependent that it moved, an unchanged copy moves along; a changed one stays where it was, and `ash update` merges it onto the new version. `ash graph <block>` shows what a change to it would reach.

### Check a change before shipping it

```
ash test                        # every block's tests, in place: fast
ash test smoke.hello            # one block, and the blocks in this workspace that use it
ash build --fast                # type-check every block, in place
ash test --isolated             # every changed block, exactly as ship would make it
ash build smoke.hello           # build it (and what depends on it) as ship would, without testing
```

Plain `ash test` and `ash build --fast` run in your workspace's harness (see "Use blocks in an app" below), installing it first when needed: each block's tests, or a type check with its kind's compiler settings, against its source in place. They are quick enough to run as you work, they run every block even when one fails, and they refuse to run while a block pins a kind its own kind may not. Plain `ash build` builds what CI would, so it is never the quick one: every changed block as ship would make it, and in a workspace that holds an app, the app too (see "Build an app the same way everywhere").

`ash test --isolated` does everything `ash ship` does up to the commit: it merges your changes onto the newest versions, gives the blocks that depend on them new versions, and builds and tests each one in isolation, dependencies first. Then it stops. Nothing is committed, published, or written to your workspace, so you can run it as often as you like; a passing `ash ship`, by contrast, makes a version for good. It works from your local copy of the universe without pulling, so `ash ship` may still find more to merge. A merge that conflicts fails without writing markers; `ash update` brings it into your workspace to resolve.

### Work on a block that has shipped

```
ash add smoke.hello            # its newest version, into blocks/smoke/hello/
ash add smoke.hello@0.0.1      # a version of your choice
ash add smoke                  # the newest version of every block in the library
```

`ash add` copies the version from your local copy of the universe exactly as it is, `package.json` included, and records it as the block's base, so `ash ship` finds nothing to do until you change it. It does not fetch, so a block someone else just shipped appears after your next command that pulls. Once changed, `ash ship` makes the next version from it: a patch by default, or `--minor` or `--major`, as with a new block. See the limits above.

When someone else shipped a newer version of a block after you started from it, `ash ship` merges your change onto that newest version, file by file as git would, and ships the result as the next version from it; your workspace gets the merged files once the ship is pushed. If the merge comes out exactly as the newest version, there is nothing to ship, and your workspace takes that version. If both sides changed the same lines, nothing ships: the files get conflict markers (`<<<<<<< workspace`, then the base, then the universe's version) and ship lists them. Edit them into shape; for a binary file both sides changed, your bytes stay in place and the universe's sit beside it as `.<file>.from-<version>`, which you delete once the file is right. Until every marker and sidecar is gone, `ash ship` refuses the block. If a merge is clean but fails its tests, nothing is written anywhere, and ship says to run `ash update` for it.

`ash update` does the same merge without shipping: it pulls the universe first, then moves each unchanged block to its newest version and merges your changes into a changed one, stopping the same way on conflicts; `ash update smoke.hello` does just that block. Use it to get someone's newer version before you start, or to bring a merge into your workspace to fix.

### Use blocks in an app

A workspace can be an app's own repo, so the app uses its blocks as live source while you build both. Commit `.ashlar/workspace.json`, `.ashlar/harness/pnpm-lock.yaml`, and `blocks/` with the app; ash keeps everything else it generates out of git.

```
pnpm create vite game --template react-ts   # or any pnpm app with a package.json
cd game
ash init                          # makes the app's directory a workspace
ash create shared game.rules      # rules both sides use
ash create node game.server       # server code; may pin node and shared blocks
ash create react-client game.board  # UI; may pin react-client and shared blocks
ash init                          # installs the harness, links the blocks into package.json
pnpm install                      # the app's own install, which ash never runs
```

Rerun `ash init` whenever you create, add, or remove a block, or change a block's dependencies; it says when there is nothing to do. It keeps a pnpm workspace in `.ashlar/harness/` with one package per block that exports the block's source in place, and adds a `"@acme/game.rules": "link:.ashlar/harness/packages/game.rules"` entry per block to the app's `dependencies` (the only entries it touches; an entry of the same name you wrote yourself is left alone). So the app imports `@acme/game.rules` as usual, and every tool sees the source under `blocks/`:

- Vite serves block source directly, with hot reload. Add `resolve: { dedupe: ['react', 'react-dom'] }` to `vite.config`, or a production build carries a second React; `ash init` warns when the app's React is not the one react-client blocks are built for (`^19.3.0`).
- Node 24 runs the server and its blocks as TypeScript, with no build step: `node --watch src/server/main.ts` restarts when a block changes. Node only strips types, so blocks the server imports can't use `enum`, `namespace`, or parameter properties; set `"erasableSyntaxOnly": true` in the server's tsconfig to catch them.
- Your editor gets each block's kind settings through a generated `blocks/tsconfig.json`, so a `shared` block shows `console` as an error.

The harness's lockfile, `.ashlar/harness/pnpm-lock.yaml`, pins every version the blocks and their tools install, so a teammate or CI gets the same ones; ash says when it changes, and you commit it with the blocks. In CI (with the `CI` variable set, as pnpm reads it), ash installs the harness only from that lockfile. If the file is missing, or doesn't match the blocks because one changed without `ash init` or `ash install`, it fails and says so rather than resolving new versions. Settings from your own pnpm config can't change what it records, and when the app's `package.json` names a `packageManager`, the harness installs with that pnpm too.

Add a dependency to a block with `ash install`, rather than by editing its `package.json`:

```
ash install ws game.server              # a caret range on ws's newest stable release
ash install --dev fast-check game.rules # only the block's own tests use it
ash install @acme/game.rules game.server  # a block of the universe: pinned exactly
```

It picks the newest stable version that is at least a day old, since pnpm holds back newer ones, and refuses what the block's env already provides, like React for a react-client block. A block of the universe is pinned at the version ship will use: the one in your workspace, or its newest published version, provided the kinds allow it (a react-client block can't pin a node block). Then it brings the harness up to date, so the block can use the package right away.

A block only says what it pins; its version comes from shipping. A pin on another block in the workspace is linked to that block's source when it names the block's base version (or, for a block not shipped yet, its first version, `0.0.1`); any other version installs from your registry. Blocks created before ash wrote `"type": "module"` into new ones need it added, or Node warns about every file. After a fresh clone, run `ash init` before or after `pnpm install`; the links work once both have run. The app must install with pnpm: npm has no `link:` entries, so npm and yarn apps are not supported yet.

### See blocks in Storybook

A react-client block keeps its stories in `stories/` beside `src/`, as `<name>.stories.tsx` files; `ash create react-client` writes a first one. They ship with the block's source but never reach its build or the package it publishes, and nothing checks them yet.

```
ash stories                           # Storybook with every block's stories; Ctrl-C stops it
ash stories --port 6006               # on a port of your own
ash stories --build storybook-static  # a static site instead
```

`ash stories` brings the harness up to date, then runs one Storybook for the whole workspace from `.ashlar/harness/preview/`, and names each react-client block with no story yet. Stories are titled by block (`game.board/board` for `blocks/game/board/stories/board.stories.tsx`), so leave `title` out of a story file's default export. Storybook finds the story files that exist when it starts, so restart it after a block's first story. The dev server listens on this machine only (`localhost`), since it serves files from anywhere in the workspace. Without a terminal (CI, a pipe) it asks nothing and opens no browser. `--build` empties its directory first, so the directory must be new, empty, or an earlier build, and never the workspace or anything in `blocks/`.

Two things at the workspace root reach every story:

- When the workspace is an app, Storybook loads the app's `vite.config.ts` (or `.mts`, `.js`, `.mjs`), so its plugins apply. For Tailwind, add `@source "../blocks";` and `@source "../stories.preview.tsx";` to the CSS file that imports Tailwind (the paths are relative to that file). Storybook runs Vite from `.ashlar/harness/preview/`, and Tailwind only looks for classes under Vite's root by itself, so without them neither the blocks' classes nor the preview file's get any CSS.
- An optional `stories.preview.tsx` (or `.ts`, `.jsx`, `.js`), committed with the app, whose default export is Storybook's preview: global CSS, decorators, providers.

```tsx
import type { Preview } from '@storybook/react-vite'
import './src/index.css'

export default {
  decorators: [
    (Story) => (
      <div className="p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Preview
```

Storybook runs it from the harness, so it works as is, but your editor resolves `@storybook/react-vite` from the app: add it to the app's devDependencies, at the version in `.ashlar/harness/preview/package.json`, to type-check this file.

### Build an app the same way everywhere

`ash build` builds what CI would, and CI runs the same command, so a build that passes on your machine passes there:

```
ash build                  # changed blocks as ship would make them, then the app
ash build --out ../build   # the same, keeping the capsule, with what the build made
ash app run deploy         # any of the app's scripts, in order, the same way
```

First come the changed blocks, built in isolation exactly as ship would make them. Then the app's own `build` script runs in a capsule: a temp copy of the app and its blocks made from the files git would check out, with the harness and the app installed from their committed lockfiles, `--frozen-lockfile`, so nothing resolves anew. Your uncommitted changes go in too, so you can check a build before committing; ash lists them, since CI won't have them until you commit. Files git ignores, `.env.local` among them, never go in, and block files git ignores are named. The scripts get ash's environment, which is how a deploy gets its tokens. The capsule is removed afterward unless you keep it with `--out`, which takes a new or empty directory, or an earlier capsule, outside the workspace.

For that, the app must be a git repo and its own pnpm project, with its own `pnpm-lock.yaml`, and both lockfiles must be committed. `ash build` checks this, and that the app's `package.json` links the blocks as `ash init` would, before it builds anything, so it fails in seconds when something is missing.

In CI, run the same `ash` you run locally: add `@ashlar/cli` to the app's `devDependencies`, so its lockfile pins the version, and run it with `pnpm exec ash`. The harness lockfile depends on that version, since the env's toolchain comes with ash. CI needs the universe too, checked out on its default branch, and `ash setup` pointed at it. A GitHub Actions job, with `@acme`'s blocks and `@ashlar/cli` both on `registry.example.com` (the app's committed `.npmrc` says so, and reads its token from `NPM_TOKEN`):

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { path: app }
      - uses: actions/checkout@v4
        with:
          repository: acme/universe
          path: universe
          token: ${{ secrets.UNIVERSE_TOKEN }}
      - uses: pnpm/action-setup@v4 # the version from the app's packageManager
        with: { package_json_file: app/package.json }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - working-directory: app
        env: { NPM_TOKEN: '${{ secrets.NPM_TOKEN }}' }
        run: |
          pnpm install --frozen-lockfile
          pnpm exec ash setup --dir ../universe --git-name ci --git-email ci@example.invalid
          pnpm exec ash build
```

GitHub sets `CI`, so `ash` installs the harness only from its committed lockfile there.

### Templates of your own

Every kind is also a template of its name. To start new blocks from something of your own, such as a component with the dependencies and test setup you always use, build it as a block in a workspace and turn it into a template:

```
ash template create card --from ui.card --description "A card with a header"
ash create card ui.panel       # starts from ui.card's files and dependencies
```

The template lands in the universe at `_templates/card/` in one commit, and teammates get it through git. It keeps the block's files, its `package.json` dependencies, and its kind; `ash create` gives the new block its own name. A template only seeds new blocks, so it never changes a block that has shipped. To change one, edit the block and rerun with `--replace`. A template can't take a kind's name (`node`), and `ash template list` leaves out any whose kind the library's env lacks, saying so. `ash create` reads templates from your local copy of the universe, so one a teammate just pushed appears after your next `ash ship`, `ash library create`, or `ash template create` pulls.

### See what depends on what

`ash graph` reads the universe, from any directory, and shows how its blocks pin each other:

```
ash graph                  # every block, at its newest version
ash graph ui               # the blocks of one library
ash graph ui.button        # its newest version: what it pins, what pins it, what a change would cascade to
ash graph ui.button@1.0.0  # an older version: what it pins and what pins it
```

A block's newest version is its highest, leaving out prereleases. Shipping a change to a block makes a new version of every block whose newest version pins it, and of every block pinning one of those, across libraries; a block pinned to an older version stays where it is, and `ash graph` names it. `ash ship` does exactly this (below). Third-party dependencies show as their blocks declare them, as ranges, since version directories keep no lockfile.

### Publish

`ash publish` pushes every universe version the registry does not have yet, from any directory:

```
ash publish --dry-run   # lists what the registry is missing, builds nothing
ash publish             # builds each missing version in a temp copy and pushes it
ash publish smoke       # only the smoke library
```

Each build installs only the block's declared dependencies plus the env's pinned toolchain, using `pnpm`, so `pnpm` must be on your PATH. No lifecycle script runs, and a block's `package.json` may not declare `scripts` at all, nor anything that changes how it installs (`pnpm`, `resolutions`, `overrides`, `packageManager`, `devEngines`); a `pnpm-workspace.yaml` at the top of a block is refused too. A block whose dependencies are other blocks in the universe pins them exactly (`"@acme/smoke.hello": "0.0.1"`), and publish pushes them first.

## Release ash

`@ashlar/cli` is the `ash` that apps pin and CI installs: one bundle, `dist/bin.mjs`, with the workspace packages inlined, so it needs only `@stricli/core` and `@clack/prompts` from the registry. To release it, raise the version in `packages/cli/package.json`, then publish; packing builds it fresh first:

```
pnpm --filter @ashlar/cli publish --no-git-checks --registry <url> --@ashlar:registry=<url>
```

Pass both registry flags, or a scope registry in your own npm config wins. `ash --version` says which one is running.

## Commands

| Command           | What it does                             |
| ----------------- | ---------------------------------------- |
| `pnpm link-cli`   | put `ash` on PATH (once per machine)     |
| `pnpm ash <args>` | run the CLI from source, in packages/cli |
| `pnpm build`      | build every package                      |
| `pnpm test`       | vitest across every package, run once    |
| `pnpm test:watch` | vitest, watch mode                       |
| `pnpm check`      | typecheck every package, then oxlint     |
| `pnpm lint`       | oxlint                                   |
| `pnpm format`     | prettier, writes in place                |

## Layout

| Path                   | What it is                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli`         | `@ashlar/cli`, the `ash` binary                                                                                                  |
| `packages/core`        | `@ashlar/core`, the domain logic: the universe, libraries, envs and task pipelines, publish                                      |
| `packages/env-default` | `@ashlar/env-default`, the default env: the kinds `ash create` offers, their templates, and the pinned toolchain they build with |
