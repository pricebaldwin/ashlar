import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Exec, type ExecResult, realExec } from '@ashlar/core'
import {
  hermeticGit,
  makeUniverse,
  tempDir,
  writeVersion,
} from '@ashlar/core/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

beforeEach(hermeticGit)

// Real git and real `--version` checks. npm's registry calls are answered
// here, so nothing reaches the network.
function machine(
  opts: {
    whoami?: Partial<ExecResult>
    gitIdentity?: 'missing'
  } = {},
): Exec {
  return async (command, args, execOpts) => {
    if (command === 'npm' && args[0] === 'whoami') {
      return {
        code: 1,
        stdout: '',
        stderr: 'npm error code E401',
        ...opts.whoami,
      }
    }
    if (command === 'npm' && args[0] === 'view') {
      return { code: 1, stdout: '{"error":{"code":"E404"}}', stderr: '' }
    }
    if (opts.gitIdentity === 'missing' && args.includes('var')) {
      return { code: 128, stdout: '', stderr: 'Committer identity unknown' }
    }
    return realExec(command, args, execOpts)
  }
}

async function savedUniverse(configDir: string): Promise<string> {
  const file = join(configDir, 'config.json')
  return JSON.parse(await readFile(file, 'utf8')).universe
}

const CREATE_FLAGS = [
  '--scope',
  '@acme',
  '--registry',
  'https://registry.example.com',
]

describe('ash setup', () => {
  it('creates a universe from flags and records it', async () => {
    const cwd = await tempDir()
    const configDir = await tempDir()
    const result = await runAsh(['setup', ...CREATE_FLAGS, '--dir', 'u'], {
      cwd,
      configDir,
      exec: machine(),
    })
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/^Toolchain\n {2}ok {4}git \d/)
    expect(result.stdout).toContain(
      `  ok    created @acme at ${join(cwd, 'u')}`,
    )
    expect(result.stdout).toContain(
      '  ok    commits as Ashlar Test <test@ashlar.invalid>\n',
    )
    expect(result.stdout).toContain(
      'not logged in. Publishing will fail until you run: npm login --registry https://registry.example.com/',
    )
    expect(result.stdout).toContain(
      `Saved to ${join(configDir, 'config.json')}`,
    )
    expect(result.stdout).toContain('Next: ash library create <name>')
    expect(await savedUniverse(configDir)).toBe(join(cwd, 'u'))
  })

  it('reports what is in place when run again, without asking anything', async () => {
    const configDir = await tempDir()
    const cwd = await tempDir()
    await runAsh(['setup', ...CREATE_FLAGS, '--dir', 'u'], {
      cwd,
      configDir,
      exec: machine(),
    })
    const again = await runAsh(['setup'], {
      cwd: await tempDir(),
      configDir,
      exec: machine({ whoami: { code: 0, stdout: 'ada\n' } }),
    })
    expect(again.exitCode).toBe(0)
    expect(again.stdout).toContain(`  ok    using @acme at ${join(cwd, 'u')}`)
    expect(again.stdout).toContain(
      '  ok    https://registry.example.com/ logged in as ada',
    )
  })

  it('walks through creating one when interactive', async () => {
    const configDir = await tempDir()
    const dir = join(await tempDir(), 'mine')
    const result = await runAsh(['setup'], {
      configDir,
      interactive: true,
      answers: [
        'Create a new universe',
        dir,
        '@acme',
        'https://registry.example.com',
      ],
      exec: machine(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(`created @acme at ${dir}`)
    expect(await savedUniverse(configDir)).toBe(dir)
  })

  it('asks again after a bad answer instead of ending setup', async () => {
    const home = await tempDir()
    const occupied = await tempDir()
    await writeFile(join(occupied, 'notes.txt'), 'mine')
    const configDir = await tempDir()
    const result = await runAsh(['setup'], {
      home,
      configDir,
      interactive: true,
      answers: [
        'Create a new universe',
        occupied,
        '~/mine',
        'not a scope!',
        'acme',
        'registry.example.com:4873',
        'https://registry.example.com:4873',
      ],
      exec: machine(),
    })
    expect(result.stderr).toBe('')
    expect(result.rejected).toEqual([
      `${occupied} already has files in it. Use a new or empty directory.`,
      '"@not a scope!" is not an npm scope (expected something like @acme)',
      '"registry.example.com:4873" is missing http:// or https:// at the start, like http://registry.example.com:4873',
    ])
    expect(result.stdout).toContain(`created @acme at ${join(home, 'mine')}`)
    expect(await savedUniverse(configDir)).toBe(join(home, 'mine'))
  })

  it('skips the new-universe questions when pointed at an existing one', async () => {
    const existing = await makeUniverse({ scope: '@acme' })
    const result = await runAsh(['setup'], {
      interactive: true,
      answers: ['Create a new universe', existing.root],
      exec: machine(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(`using @acme at ${existing.root}`)
  })

  it('expands ~ in --dir', async () => {
    const home = await tempDir()
    const result = await runAsh(
      ['setup', ...CREATE_FLAGS, '--dir', '~/blocks'],
      { home, exec: machine() },
    )
    expect(result.stdout).toContain(`created @acme at ${join(home, 'blocks')}`)
  })

  it('names the flag when a flag value is bad', async () => {
    const result = await runAsh(
      [
        'setup',
        '--scope',
        'acme',
        '--registry',
        'registry.example.com:4873',
        '--dir',
        'u',
      ],
      { cwd: await tempDir(), exec: machine() },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      '--registry: "registry.example.com:4873" is missing http:// or https://',
    )
  })

  it('refuses to create over an existing universe given by flags', async () => {
    const existing = await makeUniverse()
    const result = await runAsh(
      ['setup', ...CREATE_FLAGS, '--dir', existing.root],
      { exec: machine() },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('is already a universe. Drop --scope')
  })

  it('asks again when a clone fails', async () => {
    const origin = await makeUniverse({ scope: '@acme' })
    const dir = join(await tempDir(), 'clone')
    const missing = join(await tempDir(), 'no-such-repo')
    const result = await runAsh(['setup'], {
      interactive: true,
      answers: ['Clone an existing universe', missing, dir, origin.root, dir],
      exec: machine(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.rejected).toHaveLength(1)
    expect(result.rejected[0]).toContain(`git clone --quiet ${missing}`)
    expect(result.stdout).toContain(`cloned @acme at ${dir}`)
  })

  it('clones an existing universe, for a second machine', async () => {
    const origin = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
    const configDir = await tempDir()
    const dir = join(await tempDir(), 'clone')
    const result = await runAsh(['setup'], {
      configDir,
      interactive: true,
      answers: ['Clone an existing universe', origin.root, dir],
      exec: machine(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(`cloned @acme at ${dir}`)
    // It already has a library, so there is no "Next" hint.
    expect(result.stdout).not.toContain('Next:')
    expect(await savedUniverse(configDir)).toBe(dir)
  })

  it('records a universe that already exists on this machine', async () => {
    const existing = await makeUniverse({ scope: '@acme' })
    const configDir = await tempDir()
    const result = await runAsh(['setup', '--dir', existing.root], {
      configDir,
      exec: machine(),
    })
    expect(result.stdout).toContain(`using @acme at ${existing.root}`)
    expect(await savedUniverse(configDir)).toBe(existing.root)
  })

  it('names the flags it needs instead of prompting when not interactive', async () => {
    const result = await runAsh(['setup'], { exec: machine() })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      '--scope and --registry (to create a universe) or --from (to clone one) are required when not running interactively',
    )
  })

  it('asks for a git identity when git would only guess one', async () => {
    const exec = machine({ gitIdentity: 'missing' })
    const failed = await runAsh(['setup', ...CREATE_FLAGS, '--dir', 'u'], {
      cwd: await tempDir(),
      exec,
    })
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain('--git-name is required')

    const cwd = await tempDir()
    const result = await runAsh(
      [
        'setup',
        ...CREATE_FLAGS,
        '--dir',
        'u',
        '--git-name',
        'Ada Example',
        '--git-email',
        'ada@example.com',
      ],
      { cwd, exec },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      'commits as Ada Example <ada@example.com>, set on the universe repo only',
    )
    const local = await realExec('git', ['config', '--local', 'user.name'], {
      cwd: join(cwd, 'u'),
    })
    expect(local.stdout.trim()).toBe('Ada Example')
  })

  it('lets every other command find the universe from anywhere', async () => {
    const configDir = await tempDir()
    const elsewhere = await tempDir()
    const dir = join(await tempDir(), 'u')
    await runAsh(['setup', ...CREATE_FLAGS, '--dir', dir], {
      configDir,
      exec: machine(),
    })

    const library = await runAsh(['library', 'create', 'ui'], {
      cwd: elsewhere,
      configDir,
      exec: machine(),
    })
    expect(library.stdout).toContain(`Created library ui at ${join(dir, 'ui')}`)

    const universe = { root: dir, config: { scope: '@acme' } } as never
    await writeVersion(universe, 'ui', 'button', '1.0.0')
    const publish = await runAsh(['publish', '--dry-run'], {
      cwd: elsewhere,
      configDir,
      exec: machine(),
    })
    expect(publish.stdout).toContain('@acme/ui.button@1.0.0')
  })
})
