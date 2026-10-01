# AGENTS.md

Ashlar (`ash`), a pnpm monorepo. Setup, commands, and package layout are in `README.md` (for humans); this file holds only what an agent needs beyond that and the code. `CLAUDE.md` imports it.

## Spec and model

- `docs/spec.md` (v1.1) is the source of truth. IDs like `S5` or `E2` refer to it; each core module's header lists the IDs it covers. Spec section 11 maps IDs from the v1.0 draft, which used "uxiom" for block.
- An **env** defaults at the universe and can be overridden per library and per block. It offers **kinds** (`node`, ...), and each kind's lifecycle steps are lists of **tasks**. Core decides which blocks run and in what order; the env decides how one block is processed.

## Status

- Working: `setup`, `config`, `library create`, `init`, `create`, `ship` (new blocks only), `publish`. Every other command exits 1 with `not implemented yet`, and `deps/` and `graph/` in core hold only a header comment.
- Tasks are built-in code in `env-default` (spec T2) until ship exists; then they become blocks.
- Deferred on purpose: publish stops at the first failing version, so unrelated later versions wait until it is fixed (open question 17).

## Architecture

- `cli` parses arguments and writes output; logic goes in `core`. Core has no terminal I/O and never imports an env: the CLI passes `this.envs` in (the first is the default for a new universe), and env packages import only from `@ashlar/core`.
- Workspace packages export raw `.ts` with no build of their own. Only the CLI builds (tsdown inlines them). Don't add a per-package build unless a package is published on its own.
- The env pins its own toolchain (`NODE_TOOLCHAIN`) and installs it into each isolated build. Nothing comes from this repo's `node_modules`.
- `ENV_DEFAULT_ID` must equal env-default's `package.json` name and version (a test checks it).

## CLI rules

- **The CLI surface is the public API.** Removing, renaming, or changing the meaning of a command, flag, or positional is major; adding one is minor. `app.test.ts` snapshots every help text. Update it (`pnpm test -u`) only on purpose, and say in the commit that the surface changed.
- One module per command in `src/commands/`, exporting `<name>Command` (`build` exports `buildBlocksCommand`). Declare flag types as an interface next to the command so Stricli checks them against the function signature (why Stricli replaced commander).
- Flags are camelCase in code and kebab-case on the command line. Booleans set `withNegated: false` unless `--no-<flag>` is wanted.
- Commands touch the terminal only through `this` (`AshContext`), never `process` or `console`, so `runAsh` can test them in-process.
- Every prompt has a flag (`flagOrAsk`). Non-interactive, a missing flag is an error naming it, never a prompt, so CI never hangs.
- Validate answers as they are given: pass `validate` to `flagOrAsk` (`check()` turns a core function that throws `AshError` into one). A bad typed answer is re-asked in place; a bad flag value is an error. Validating later in core throws away every earlier answer.
- Paths from flags and answers go through `resolvePath`, or `~/x` becomes a directory literally named `~`.
- Expected failures: core throws `AshError`, and each command wraps its body in `expected()`, which returns it as an `Error` (exit 1). Anything else is a bug and keeps its stack. Stricli usage errors exit 251 (unknown command) and 252 (bad argument).
- Find the universe with `resolveUniverse({ cwd, configDir })`, never by assuming the cwd. Only `ash setup` writes the user config.

## Processes, git, registries

- Run git, npm, pnpm, and tsc through `Exec` (`this.exec`, `ctx.exec` in tasks), never `child_process`.
- Never commit with a guessed identity: commits and `readGitIdentity` pass `-c user.useConfigOnly=true`. Setup sets a missing identity on the universe repo only, never globally.
- Never read or write registry credentials; publishing goes through the npm CLI. Reject registry URLs containing a user or password (they get committed). Every npm call passes `--<scope>:registry=<url>` as well as `--registry`, or a user-level scope registry wins.
- No lifecycle script ever runs: manifests may not declare `scripts`, and both install and `npm publish` pass `--ignore-scripts`.

## TypeScript and tests

- Local imports use the `.ts` extension. `verbatimModuleSyntax` is on, so types need `import type`. Unused locals and parameters are errors. `pnpm check` is the gate before committing.
- Tests go in `__tests__/` beside the code. Shared fixtures come from `@ashlar/core/testing` (`makeUniverse`, `writeVersion`, `tempDir`, `hermeticGit`). CLI tests use `runAsh` (`src/test-context.ts`), which defaults `home` and `configDir` to temp paths; scripted answers pass through each prompt's check, and rejected ones land in `result.rejected`.
- Tests that commit call `hermeticGit()`. The publish test runs Verdaccio in-process on a random port with `npm_config_userconfig` at a temp file; it needs `pnpm` and `npm` on PATH and network or a warm pnpm store.

## Nothing personal in committed files

Code, tests, help text, and docs use placeholders: scope `@acme` (or `@test`, `@other`), registries on `registry.example.com`, `*.invalid`, or `localhost:4873`, names like `world`. Never a contributor's own scope, hosts, name, or home paths. Smoke publishes to a real registry run by hand from a scratch directory, never as tests. Personal details and the identifiers to grep for before committing go in `CLAUDE.local.md`, which git ignores.

## Keep the docs current

Before calling a task done, fix any doc your change made wrong, in the same change.

| If you changed | Update |
| --- | --- |
| scripts, dependencies, tool versions, or what a fresh clone must do | README getting started and commands |
| which commands work, or how a spec requirement was met | Status above; `docs/spec.md` if the spec itself changed |
| workspace packages | README layout table |
| a deliberate constraint or a road not taken | this file, and README if users see it |

- Run a command before documenting it.
- Record deliberate omissions with the reason, or the next agent will undo them.
- Delete docs for code that no longer exists.
- State the failure mode, not just the step.
- No em-dashes in docs, CLI output, or UI copy.
