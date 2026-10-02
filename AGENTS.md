# AGENTS.md

Ashlar (`ash`), a pnpm monorepo. Setup, commands, and package layout are in `README.md` (for humans); this file holds only what an agent needs beyond that and the code. `CLAUDE.md` imports it.

## Spec and model

- `docs/spec.md` (v1.6) is the source of truth. IDs like `S5` or `E2` refer to it; each core module's header lists the IDs it covers. Spec section 11 lists what changed in each version, back to the v1.0 draft, which used "uxiom" for block.
- The spec is not committed (it carries the author's own scope and hosts), so a fresh clone has no `docs/`. Ask for it rather than guessing what an ID means.
- An **env** defaults at the universe and can be overridden per library and per block. It offers **kinds** (`node`, ...), and each kind's lifecycle steps are lists of **tasks**. Core decides which blocks run and in what order; the env decides how one block is processed.

## Status

- Working: `setup`, `config`, `library create`, `init`, `template list`, `template create`, `create`, `add`, `update`, `ship`, `publish`, `graph`. `ship --scratch` exits 1 with `not implemented yet`. Every other command exits 1 with `not implemented yet`, and `deps/` in core holds only a header comment.
- `graph/` in core builds the dependency graph from the universe alone: newest versions, pins both ways, and the cascade (S3). A block's newest version is the highest stable semver, never directory order (1.10.0 sorts before 1.9.0 by name), and never a prerelease, since bumping one releases it (`inc('1.1.0-beta.1', 'patch')` is `1.1.0`). Third-party entries are the specs blocks declare: version directories hold no lockfile, so G3's resolved versions wait (open question 23).
- Tasks are built-in code in `env-default` (spec T2). Ship now handles changes to existing blocks, merges, and the cascade, so T2 (tasks and envs as blocks) is unblocked; it has not started.
- A template is a kind's built-in or one of the universe's own at `_templates/<name>/` (K4-K8), made from a workspace block by `ash template create`; there is no command to write one by hand, on purpose (L3). Templates only seed a new block, and nothing at build, ship, or publish reads `_templates/`, so they change freely and carry no version. Kind names are reserved for the built-ins, and a later clash fails naming both rather than picking one. `ash create` reads `_templates/` from the local checkout and does not fetch, on purpose: create never touches the network, so a template pushed from elsewhere shows up after the next command that syncs. Kinds of the user's own wait for T2, since a kind decides build output and must never change once a version records it. A kind's `description` is display text, not toolchain, tasks, or output, so it changes within an env version.
- Deferred on purpose: publish stops at the first failing version, so unrelated later versions wait until it is fixed (open question 17). On-ship publish runs that whole routine (P2, P3), not just what was shipped, so an unrelated broken version can fail it after the ship commit; ship then says to run `ash publish`.
- Ship merges a change made on an older base onto the block's newest version in memory while planning (`planShip` takes an `Exec` for it) and verifies the merged snapshot; a merged block's workspace copy gets the merge only after the push. A conflict writes only the conflicted blocks into the workspace (`takeMerge`) and commits nothing; clean merges in the same ship stay as they were and merge the same way next time. A merge that comes out as the newest version ships nothing, and the workspace takes that version. A clean merge that fails verify writes nothing and points to `ash update`, which brings the merge into the workspace to fix.
- The cascade (S3): `planShip` asks the graph's `cascadeOf` for the newest version of every block that pins a version the ship replaces (for a merge, the newest it merged onto; otherwise its base), transitively, and plans a patch of each from that newest version, keeping its `builtWith` env (E4) and failing at plan time on an env or kind this ash doesn't know. Then `movePins` moves every pin on a replaced version, in cascaded and changed blocks alike, to its replacement, so a block both changed and depended on ships once. Everything is verified dependencies first through the stage and committed together; a dependent that fails writes nothing anywhere. A cascaded version's source is its predecessor's version directory, so `recordShipped` writes only a workspace copy that follows it (unchanged, on the replaced version) and never the universe. Cascaded versions are always patches (open question 6).
- A merge that conflicts records the block under `merging` in `workspace.json` (left out of the file when empty), with its base already moved to the version merged onto. `conflictsLeft` decides whether it is resolved from the files alone: a line of ash's labelled markers, a binary conflict's sidecar, or an unparseable package.json. Update changes nothing in an unresolved block, never merging onto markers, and ship refuses one, since markers in a file the compiler never reads would otherwise ship.
- Ship commits and, on failure, removes exactly each item's `created` path: a new block's directory, or a changed block's new version directory, never an older version. It writes the workspace (package.json and bases, `recordShipped`) only after the push succeeds: a rejected push is redone by dropping the commit and rerunning ship, and a base recorded for a version that never reached the upstream would make that rerun merge from the wrong place. That is why the push-failure message no longer suggests `git pull --rebase`.
- Ship leaves out step 1 (the fast workspace build): it needs the `.ashlar/harness/` that W3 describes, which nothing generates yet. The isolated build and tests (step 3) are the gate. `--scratch` is not implemented.
- Blocks in one ship may pin each other at the versions ship gives them (S7): `planShip` orders items dependencies first with publish's `publishOrder` (a cycle fails), `runShip` packs each build another item pins, and an item that pins one installs through the stage (`stage/`, open question 19). A pin on any other unpublished version still fails before building.
- `env-default` is still 0.1.0, changed in place twice while nothing anywhere had shipped with it: it gained vitest and a test task, then moved to TypeScript 7, vitest 5, and jsdom 30, with node pinning vite (2026-10-01). It also gained the `shared` and `react-client` kinds within 0.1.0: adding a kind leaves every existing kind's toolchain, tasks, and output as they were, so versions recorded against 0.1.0 still rebuild the same (E3, E8). From the first real ship on, any change to what an existing kind installs, runs, or writes is a new env version, kept beside the old one so versions recorded against it still rebuild; otherwise rebuilding an old version changes what it was. The test that snapshots every file node writes is the guard. An older `ash` that lacks a kind fails with `has no kind`; it never builds differently.
- Pin toolchain versions that are at least a day old (`npm view <pkg> time`). pnpm's minimum release age does not protect the env's pins: in the isolated install it accepts a newer exact version and writes a `minimumReleaseAgeExclude` into the work dir. This repo's own lockfile is guarded (an install fails with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`); don't add an exclusion to `pnpm-workspace.yaml` to get a fresh release in.
- Not built on purpose: `react-server` (spec section 8), and a Vite library build for `react-client`. react-client builds with tsc and `checkImports` refuses CSS imports, because tsc would not copy the CSS and the package would ship broken. CSS support means a bundler step, which is a new kind or env version.
- Stories are not a kind's lifecycle step (`Kind` has `build` and `test` only). Storybook belongs to the workspace setup of an env that offers React kinds, generated into `.ashlar/harness/` (W3) once the harness exists.
- `shared` compiles against the language alone (`lib: ES2022`, no `types`), so `process`, `console`, timers, and `URL` are compile errors. That holds only as far as its dependencies' types allow: one that references Node's types brings them back (open question 13).

## Architecture

- `cli` parses arguments and writes output; logic goes in `core`. Core has no terminal I/O and never imports an env: the CLI passes `this.envs` in (the first is the default for a new universe), and env packages import only from `@ashlar/core`.
- Workspace packages export raw `.ts` with no build of their own. Only the CLI builds (tsdown inlines them). Don't add a per-package build unless a package is published on its own.
- The env pins its own toolchain (`TOOLCHAIN`, one table for every kind, so kinds agree on versions per E7) and each kind installs its own subset into each isolated build. Nothing comes from this repo's `node_modules`.
- Every kind is `tsKind` with different options (toolchain, compiler options, test config, template). Node's options are frozen within 0.1.0, so a new need is an option a new kind turns on (like `checkImports`), never a change to what node does.
- `ENV_DEFAULT_ID` must equal env-default's `package.json` name and version (a test checks it).

## CLI rules

- **The CLI surface is the public API.** Removing, renaming, or changing the meaning of a command, flag, or positional is major; adding one is minor. `app.test.ts` snapshots every help text. Update it (`pnpm test -u`) only on purpose, and say in the commit that the surface changed.
- One module per command in `src/commands/`, exporting `<name>Command` (`build` exports `buildBlocksCommand`). Declare flag types as an interface next to the command so Stricli checks them against the function signature (why Stricli replaced commander).
- Flags are camelCase in code and kebab-case on the command line. Booleans set `withNegated: false` unless `--no-<flag>` is wanted.
- Commands touch the terminal only through `this` (`AshContext`), never `process` or `console`, so `runAsh` can test them in-process.
- Every prompt has a flag (`flagOrAsk`), or for `ash create` a positional that is asked for when left out. Non-interactive, a missing flag or positional is an error naming it, never a prompt, so CI never hangs.
- Validate answers as they are given: pass `validate` to `flagOrAsk` (`check()` turns a core function that throws or rejects with `AshError` into one). A bad typed answer is re-asked in place; a bad flag value is an error. Validating later in core throws away every earlier answer.
- Paths from flags and answers go through `resolvePath`, or `~/x` becomes a directory literally named `~`.
- Expected failures: core throws `AshError`, and each command wraps its body in `expected()`, which returns it as an `Error` (exit 1). Anything else is a bug and keeps its stack. Stricli usage errors exit 251 (unknown command) and 252 (bad argument).
- Find the universe with `resolveUniverse({ cwd, configDir })`, never by assuming the cwd, and the workspace with `resolveWorkspace({ cwd, universe })`. Only `ash setup` writes the user config. A workspace records the universe's scope, not its path: V7 allows several checkouts, and the scope is unique (V6).
- Blocks are written `library.block` on the command line and parsed with `parseBlockRef` (U8). The path form `library/block` is refused, not accepted as an alias.

## Processes, git, registries

- Run git, npm, pnpm, and tsc through `Exec` (`this.exec`, `ctx.exec` in tasks), never `child_process`.
- Never commit with a guessed identity: commits and `readGitIdentity` pass `-c user.useConfigOnly=true`. Setup sets a missing identity on the universe repo only, never globally.
- A block that pins a build not published yet installs through `serveStage` (`stage/`): a loopback registry for the universe's scope, serving the staged builds and every other version of the scope the install reaches, downloaded with `npm pack` so the user's login applies. The env sees only another URL in `ctx.registries`, so no env changes. Don't reach for pnpm overrides: pnpm 11 ignores the `pnpm` field in `package.json`, and ignores a work-dir `pnpm-workspace.yaml` under the `--ignore-workspace` env-default 0.1.0 installs with (checked on pnpm 11.20; the pnpm on PATH is not pinned by any env).
- The three-way merge (`merge/`, S5) runs `git merge-file` through `Exec`, which needs no repository. It merges in place on temp copies rather than with `-p`, because `realExec` decodes stdout as UTF-8 and would mangle other encodings. It always passes `--diff3` and three `-L` labels (`workspace`, `<key>@<base> (base)`, `<key>@<tip> (universe)`), so neither the user's `merge.conflictStyle` nor temp paths reach the markers; `--zdiff3` would need git 2.35, which setup does not check. A file one side left alone never reaches git. package.json merges as JSON after each side takes the tip's name, version, and builtWith, in the tip's key order, so a merge equal to the tip is the tip byte for byte. A binary file changed on both sides keeps the workspace's bytes and puts the tip's in a dot sidecar (`.<file>.from-<tip>`), which S6 never ships.
- Never read or write registry credentials; publishing goes through the npm CLI. Reject registry URLs containing a user or password (they get committed). Every npm call passes `--<scope>:registry=<url>` as well as `--registry`, or a user-level scope registry wins.
- No lifecycle script ever runs: manifests may not declare `scripts`, and both install and `npm publish` pass `--ignore-scripts`.
- A block never decides how it installs. The env's install spreads the manifest into `package.json`, so `parseBlockManifest` refuses `pnpm`, `resolutions`, `overrides`, `packageManager`, and `devEngines`, which pnpm acts on, and a block's top-level `pnpm-workspace.yaml` is refused in `block-files.ts` and again by `isolate()`. Without this a block could override its own toolchain (E1).
- Commands that commit to the universe call `syncUniverse` first and `pushUniverse` after the commit (V8). `ash update` calls `syncUniverse` too, to pull, and never commits or pushes. The dirty check counts tracked files only, so an untracked `.DS_Store` never blocks a ship. When a commit fails, remove what was written and call `unstagePaths`: `git add` has already staged it, and a leftover staged file makes the next run's dirty check refuse.
- What a block is made of is `block-files.ts`: everything but dot paths, `node_modules`, and a top-level `dist/`; symlinks and a top-level `pnpm-workspace.yaml` are refused (S6). Ship verifies and commits the same snapshot, and compares a block with its base by this set.

## TypeScript and tests

- Local imports use the `.ts` extension. `verbatimModuleSyntax` is on, so types need `import type`. Unused locals and parameters are errors. `pnpm check` is the gate before committing.
- Tests go in `__tests__/` beside the code. Shared fixtures come from `@ashlar/core/testing` (`makeUniverse`, `writeVersion`, `tempDir`, `hermeticGit`; `testEnv` for a kind that runs no tools, `fakeRegistry`, and `addRemote`/`cloneRemote` for an upstream). CLI tests use `runAsh` (`src/test-context.ts`), which defaults `home` and `configDir` to temp paths; scripted answers pass through each prompt's check, and rejected ones land in `result.rejected`.
- Tests that commit call `hermeticGit()`. The publish and ship tests run Verdaccio in-process (`src/test-registry.ts`) on a random port with `npm_config_userconfig` at a temp file; they need `pnpm` and `npm` on PATH and network or a warm pnpm store. The node kind's tests run vitest inside vitest, which works as is.

## Nothing personal in committed files

Code, tests, help text, and docs use placeholders: scope `@acme` (or `@test`, `@other`), registries on `registry.example.com`, `*.invalid`, or `localhost:4873`, names like `world`. Never a contributor's own scope, hosts, name, or home paths. Smoke publishes to a real registry run by hand from a scratch directory, never as tests. Personal details and the identifiers to grep for before committing go in `CLAUDE.local.md`, which git ignores.

## Keep the docs current

Before calling a task done, fix any doc your change made wrong, in the same change.

| If you changed                                                      | Update                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------- |
| scripts, dependencies, tool versions, or what a fresh clone must do | README getting started and commands                     |
| which commands work, or how a spec requirement was met              | Status above; `docs/spec.md` if the spec itself changed |
| workspace packages                                                  | README layout table                                     |
| a deliberate constraint or a road not taken                         | this file, and README if users see it                   |

- Run a command before documenting it.
- Record deliberate omissions with the reason, or the next agent will undo them.
- Delete docs for code that no longer exists.
- State the failure mode, not just the step.
- No em-dashes in docs, CLI output, or UI copy.
