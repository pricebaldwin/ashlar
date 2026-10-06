#!/usr/bin/env node
import { defaultConfigDir, realExec } from '@ashlar/core'
import { envDefault } from '@ashlar/env-default'
import { run } from '@stricli/core'
import { homedir } from 'node:os'
import { app } from './app.ts'
import { realAttach } from './attach.ts'
import { clackPrompter } from './prompt.ts'

await run(app, process.argv.slice(2), {
  process,
  prompt: clackPrompter,
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ci: !['', 'false', '0'].includes(process.env.CI ?? ''),
  cwd: process.cwd(),
  home: homedir(),
  configDir: defaultConfigDir(process.env, homedir()),
  exec: realExec,
  attach: realAttach,
  envs: [envDefault],
})
