import {
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Exec, realExec } from '../../exec/index.ts'
import { writeJson } from '../../files.ts'
import { linkApp, planHarness, writeHarness } from '../../harness/index.ts'
import { fakeRegistry, makeUniverse, tempDir, testEnv } from '../../testing.ts'
import {
  createBlock,
  initWorkspace,
  loadWorkspace,
} from '../../workspace/index.ts'
import {
  checkCapsuleOutput,
  listAppFiles,
  prepareCapsule,
  removeCapsule,
} from '../index.ts'

const git = async (args: string[], cwd: string) =>
  (await realExec('git', args, { cwd })).stdout.trim()

// pnpm, faked: records each install, and makes the node_modules and, when
// not frozen and missing, the lockfile it would.
function fakePnpm() {
  const calls: string[] = []
  const exec: Exec = async (command, args, opts) => {
    if (command !== 'pnpm') return realExec(command, args, opts)
    calls.push(
      `${args[0]} ${args.includes('--frozen-lockfile') ? 'frozen' : 'not frozen'} in ${opts.cwd}`,
    )
    const lock = join(opts.cwd, 'pnpm-lock.yaml')
    if (
      !args.includes('--frozen-lockfile') &&
      (await readFile(lock).catch(() => undefined)) === undefined
    ) {
      await writeFile(lock, 'lockfileVersion: fake\n')
    }
    await mkdir(join(opts.cwd, 'node_modules'), { recursive: true })
    for (const dir of await readdir(join(opts.cwd, 'packages')).catch(
      () => [],
    )) {
      await mkdir(join(opts.cwd, 'packages', dir, 'node_modules'), {
        recursive: true,
      })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { exec, calls }
}

// An app workspace, committed: a package.json with a build script and its
// lockfile, one block linked into it, and the harness lockfile.
async function setUp(
  opts: { readonly exec?: Exec; readonly under?: string } = {},
) {
  const universe = await makeUniverse({ scope: '@acme', libraries: ['game'] })
  const repo = await tempDir()
  const dir = opts.under ? join(repo, opts.under) : repo
  await mkdir(dir, { recursive: true })
  const { workspace } = await initWorkspace({ dir, universe })
  const envs = [testEnv()]
  const exec = opts.exec ?? fakePnpm().exec
  await writeJson(join(dir, 'package.json'), {
    name: 'game',
    private: true,
    scripts: { build: 'vite build', deploy: 'echo deploy' },
  })
  await writeFile(join(dir, '.gitignore'), 'node_modules\ndist\n.env.local\n')
  const rules = await createBlock({
    universe,
    workspace,
    envs,
    template: 'node',
    library: 'game',
    block: 'rules',
  })
  const s = { universe, workspace, envs, registry: fakeRegistry({}) }
  const plan = await planHarness(s)
  await writeHarness(plan, { workspace, exec })
  await linkApp(workspace, plan.links)
  if (opts.exec) {
    await realExec('pnpm', ['install', '--ignore-scripts'], { cwd: dir })
  } else {
    await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: app\n')
  }
  await git(['init', '--quiet', '--initial-branch=main'], repo)
  await git(['add', '-A'], repo)
  await git(['commit', '--quiet', '-m', 'app'], repo)
  const reload = async () => loadWorkspace(dir)
  return { ...s, dir, repo, rules: rules.dir, reload }
}

// Every file under dir, with its bytes or link target, for comparing.
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name)
    if (path.includes(`${join(dir, '.git')}`)) continue
    if (entry.isSymbolicLink()) out[path] = `-> ${await readlink(path)}`
    else if (entry.isFile()) out[path] = await readFile(path, 'utf8')
  }
  return out
}

describe('listAppFiles', () => {
  it('takes what git would check out, with what is uncommitted, and names ignored block files', async () => {
    const s = await setUp()
    await mkdir(join(s.dir, 'src'))
    await writeFile(join(s.dir, 'src', 'main.ts'), '// new\n')
    await writeFile(join(s.dir, '.env.local'), 'SECRET=1\n')
    await writeFile(
      join(s.dir, '.gitignore'),
      'node_modules\ndist\n.env.local\nnotes.txt\n',
    )
    await writeFile(join(s.rules, 'notes.txt'), 'ignored\n')
    await symlink('src/main.ts', join(s.dir, 'main.ts'))
    await rm(join(s.dir, '.ashlar', 'workspace.json'))
    await writeFile(
      join(s.dir, '.ashlar', 'workspace.json'),
      '{"scope":"@acme","bases":{}}\n',
    )
    const files = await listAppFiles(await s.reload(), realExec)
    expect(files).toEqual({
      files: [
        '.ashlar/.gitignore',
        '.ashlar/harness/pnpm-lock.yaml',
        '.ashlar/workspace.json',
        '.gitignore',
        'blocks/game/rules/package.json',
        'blocks/game/rules/src/__tests__/index.test.ts',
        'blocks/game/rules/src/index.ts',
        'main.ts',
        'package.json',
        'pnpm-lock.yaml',
        'src/main.ts',
      ],
      uncommitted: [
        '.ashlar/workspace.json',
        '.gitignore',
        'main.ts',
        'src/main.ts',
      ],
      leftOut: ['blocks/game/rules/notes.txt'],
    })
  })

  it('works for an app below the root of its repo', async () => {
    const s = await setUp({ under: 'apps/game' })
    const { files } = await listAppFiles(s.workspace, realExec)
    expect(files).toContain('package.json')
    expect(files).toContain('blocks/game/rules/src/index.ts')
  })

  it('refuses what CI could not check out the same way', async () => {
    const notGit = await tempDir()
    const universe = await makeUniverse({ scope: '@acme' })
    const { workspace } = await initWorkspace({ dir: notGit, universe })
    await expect(listAppFiles(workspace, realExec)).rejects.toThrow(
      'is not in a git repo',
    )

    const s = await setUp()
    await symlink('/etc/hosts', join(s.dir, 'hosts'))
    await expect(listAppFiles(s.workspace, realExec)).rejects.toThrow(
      'hosts is a link to /etc/hosts, outside the app',
    )
    await rm(join(s.dir, 'hosts'))

    const head = await git(['rev-parse', 'HEAD'], s.repo)
    await git(
      ['update-index', '--add', '--cacheinfo', `160000,${head},vendored`],
      s.repo,
    )
    await expect(listAppFiles(s.workspace, realExec)).rejects.toThrow(
      'vendored is a git submodule',
    )
    await git(['rm', '--cached', '--quiet', 'vendored'], s.repo)

    await mkdir(join(s.dir, 'inner'))
    await git(['init', '--quiet'], join(s.dir, 'inner'))
    await writeFile(join(s.dir, 'inner', 'a.txt'), 'a\n')
    await expect(listAppFiles(s.workspace, realExec)).rejects.toThrow(
      'inner/ is a git repo inside the app',
    )

    const nested = await setUp({ under: 'apps/game' })
    await writeFile(join(nested.repo, 'pnpm-workspace.yaml'), 'packages: []\n')
    await expect(listAppFiles(nested.workspace, realExec)).rejects.toThrow(
      'makes the app part of a bigger pnpm project',
    )
  })
})

describe('prepareCapsule', () => {
  it('copies the app, installs both lockfiles frozen, and leaves the workspace as it was', async () => {
    const s = await setUp()
    const before = await snapshot(s.dir)
    const pnpm = fakePnpm()
    const capsule = await prepareCapsule({
      ...s,
      exec: pnpm.exec,
      scripts: ['build', 'deploy'],
    })
    expect(capsule.kept).toBe(false)
    expect(capsule.root).toBe(await realpath(capsule.root))
    expect(pnpm.calls).toEqual([
      `install frozen in ${join(capsule.root, '.ashlar', 'harness')}`,
      `install frozen in ${capsule.root}`,
    ])
    expect(capsule.runs).toEqual([
      {
        script: 'build',
        command: 'pnpm',
        args: ['run', 'build'],
        cwd: capsule.root,
      },
      {
        script: 'deploy',
        command: 'pnpm',
        args: ['run', 'deploy'],
        cwd: capsule.root,
      },
    ])
    // The capsule's block links into the capsule's own harness.
    expect(
      await realpath(
        join(capsule.root, 'blocks', 'game', 'rules', 'node_modules'),
      ),
    ).toBe(
      join(
        capsule.root,
        '.ashlar',
        'harness',
        'packages',
        'game.rules',
        'node_modules',
      ),
    )
    expect(
      JSON.parse(
        await readFile(join(capsule.root, '.ashlar', 'capsule.json'), 'utf8'),
      ),
    ).toEqual({ workspace: s.dir })
    expect(await snapshot(s.dir)).toEqual(before)
    expect(await git(['status', '--porcelain'], s.repo)).toBe('')

    await removeCapsule(capsule)
    await expect(readdir(capsule.root)).rejects.toThrow()
  })

  it('keeps a capsule made at --out, and reuses it', async () => {
    const s = await setUp()
    const out = join(await tempDir(), 'capsule')
    const first = await prepareCapsule({
      ...s,
      exec: fakePnpm().exec,
      scripts: ['build'],
      out,
    })
    expect(first).toMatchObject({ root: await realpath(out), kept: true })
    await removeCapsule(first)
    await writeFile(join(out, 'stray.txt'), 'from before\n')
    await prepareCapsule({
      ...s,
      exec: fakePnpm().exec,
      scripts: ['build'],
      out,
    })
    await expect(readFile(join(out, 'stray.txt'))).rejects.toThrow()
  })

  it('refuses before copying anything, saying what to do', async () => {
    const fail = async (
      s: Awaited<ReturnType<typeof setUp>>,
      message: string,
      more: { scripts?: string[]; out?: string } = {},
    ) => {
      const pnpm = fakePnpm()
      await expect(
        prepareCapsule({
          ...s,
          workspace: await s.reload(),
          exec: pnpm.exec,
          scripts: ['build'],
          ...more,
        }),
      ).rejects.toThrow(message)
      expect(pnpm.calls).toEqual([])
    }

    const s = await setUp()
    await fail(s, 'The app\'s package.json has no "test" script.', {
      scripts: ['build', 'test'],
    })
    await fail(s, 'is in the workspace', { out: join(s.dir, 'out') })
    const busy = await tempDir()
    await writeFile(join(busy, 'mine.txt'), 'keep\n')
    await fail(s, "holds files that aren't an earlier capsule", { out: busy })
    const pnpmWorkspace = await tempDir()
    await writeFile(
      join(pnpmWorkspace, 'pnpm-workspace.yaml'),
      'packages: []\n',
    )
    await fail(s, 'is inside the pnpm workspace at', {
      out: join(pnpmWorkspace, 'out'),
    })

    const harnessLock = join(s.dir, '.ashlar', 'harness', 'pnpm-lock.yaml')
    const harnessLockText = await readFile(harnessLock, 'utf8')
    await rm(harnessLock)
    await fail(
      s,
      '.ashlar/harness/pnpm-lock.yaml is missing, or git ignores it. Run `ash init`, and commit',
    )
    await writeFile(harnessLock, harnessLockText)
    await rm(join(s.dir, 'pnpm-lock.yaml'))
    await fail(
      s,
      'The app has no pnpm-lock.yaml, or git ignores it. Run pnpm install, and commit',
    )
    await git(['checkout', '--', 'pnpm-lock.yaml'], s.repo)

    const workspaceFile = join(s.dir, '.ashlar', 'workspace.json')
    const config = JSON.parse(await readFile(workspaceFile, 'utf8'))
    await writeJson(workspaceFile, {
      ...config,
      merging: {
        'game.rules': { from: '0.0.1', onto: '0.0.2', files: ['src/index.ts'] },
      },
    })
    await writeFile(
      join(s.rules, 'src', 'index.ts'),
      '<<<<<<< workspace\nours\n||||||| game.rules@0.0.1 (base)\n=======\ntheirs\n>>>>>>> game.rules@0.0.2 (universe)\n',
    )
    await fail(
      s,
      'game.rules still has conflicts from merging onto 0.0.2, in src/index.ts',
    )

    const noApp = await setUp()
    await rm(join(noApp.dir, 'package.json'))
    await fail(
      noApp,
      'has no app: there is no package.json at the workspace root',
    )
  })

  it("refuses an app that doesn't link the blocks as ash init would, but not one pinning a block its own way", async () => {
    const s = await setUp()
    const app = join(s.dir, 'package.json')
    const manifest = JSON.parse(await readFile(app, 'utf8'))
    await writeJson(app, { ...manifest, dependencies: {} })
    await expect(
      prepareCapsule({ ...s, exec: fakePnpm().exec, scripts: ['build'] }),
    ).rejects.toThrow(
      "The app's package.json doesn't link the blocks as `ash init` would (@acme/game.rules). Run `ash init`",
    )
    await writeJson(app, {
      ...manifest,
      dependencies: { '@acme/game.rules': '0.0.1' },
    })
    const capsule = await prepareCapsule({
      ...s,
      exec: fakePnpm().exec,
      scripts: ['build'],
    })
    await removeCapsule(capsule)
  })

  it('refuses blocks the harness would leave out', async () => {
    const s = await setUp()
    const manifest = join(s.rules, 'package.json')
    await writeJson(manifest, {
      ...JSON.parse(await readFile(manifest, 'utf8')),
      dependencies: { '@acme/game.board': '0.0.7' },
    })
    await expect(
      prepareCapsule({ ...s, exec: fakePnpm().exec, scripts: ['build'] }),
    ).rejects.toThrow("The blocks can't all be installed as they are:\n- ")
  })

  it('installs for real, so the capsule uses its own copy of each block', async () => {
    // testEnv installs no tools, so this needs no network.
    const s = await setUp({ exec: realExec })
    const capsule = await prepareCapsule({
      ...s,
      exec: realExec,
      scripts: ['build'],
    })
    try {
      expect(
        await realpath(
          join(
            capsule.root,
            'node_modules',
            '@acme',
            'game.rules',
            'src',
            'index.ts',
          ),
        ),
      ).toBe(join(capsule.root, 'blocks', 'game', 'rules', 'src', 'index.ts'))
    } finally {
      await removeCapsule(capsule)
    }
  }, 120_000)
})

describe('checkCapsuleOutput', () => {
  it('takes a new or empty directory, or an earlier capsule', async () => {
    const s = await setUp()
    const parent = await tempDir()
    await expect(
      checkCapsuleOutput(join(parent, 'new'), s),
    ).resolves.toBeUndefined()
    await expect(checkCapsuleOutput(parent, s)).resolves.toBeUndefined()
    await mkdir(join(parent, '.ashlar'))
    await writeFile(join(parent, '.ashlar', 'capsule.json'), '{}\n')
    await writeFile(join(parent, 'other.txt'), '')
    await expect(checkCapsuleOutput(parent, s)).resolves.toBeUndefined()
    await expect(checkCapsuleOutput(s.dir, s)).rejects.toThrow(
      'is in the workspace',
    )
    await expect(checkCapsuleOutput(join(s.dir, '..'), s)).rejects.toThrow(
      'holds the workspace',
    )
    await expect(
      checkCapsuleOutput(join(s.universe.root, 'x'), s),
    ).rejects.toThrow('is in the universe')
  })
})
