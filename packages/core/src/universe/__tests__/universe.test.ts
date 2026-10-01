import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Exec, realExec } from '../../exec/index.ts'
import { hermeticGit, makeUniverse, tempDir } from '../../testing.ts'
import { updateUserConfig } from '../../user/index.ts'
import {
  cloneUniverse,
  createUniverse,
  findUniverseRoot,
  isUniverse,
  loadUniverse,
  resolveUniverse,
  normalizeRegistryUrl,
  parseUniverseConfig,
  publishTarget,
} from '../index.ts'

const valid = {
  scope: '@acme',
  registries: {
    '@acme': 'https://registry.example.com',
    '@other': 'https://other.example.com/',
  },
  env: '@ashlar/env-default@0.1.0',
  publish: 'on-ship',
}

describe('parseUniverseConfig', () => {
  it('normalizes registry URLs and finds the publish target', () => {
    const config = parseUniverseConfig(valid, 'test')
    expect(config.registries).toEqual({
      '@acme': 'https://registry.example.com/',
      '@other': 'https://other.example.com/',
    })
    expect(publishTarget(config)).toBe('https://registry.example.com/')
  })

  it.each([
    [{ ...valid, scope: 'pb' }, '"pb" is not an npm scope'],
    [
      { ...valid, registries: { '@other': 'https://other.example.com/' } },
      'no entry for @acme',
    ],
    [
      { ...valid, registries: { '@acme': 'registry.example.com:4873' } },
      'is missing http:// or https:// at the start, like http://registry.example.com:4873',
    ],
    [
      { ...valid, registries: { '@acme': 'ftp://registry.example.com' } },
      'not an http or https registry URL',
    ],
    [{ ...valid, registries: { '@acme': 42 } }, 'must be a URL string'],
    [{ ...valid, env: '' }, '"env" must name an env'],
    [{ ...valid, publish: 'sometimes' }, '"publish" must be'],
    [[], 'expected a JSON object'],
  ])('rejects %j', (raw, message) => {
    expect(() => parseUniverseConfig(raw, 'ashlar.universe.json')).toThrow(
      `ashlar.universe.json: `,
    )
    expect(() => parseUniverseConfig(raw, 'ashlar.universe.json')).toThrow(
      message,
    )
  })
})

describe('normalizeRegistryUrl', () => {
  it('refuses credentials in the URL, since it gets committed', () => {
    expect(() =>
      normalizeRegistryUrl('https://me:s3cret@registry.example.com/'),
    ).toThrow('must not contain a user name or password')
  })

  it('always ends in a slash', () => {
    expect(normalizeRegistryUrl('https://registry.example.com')).toBe(
      'https://registry.example.com/',
    )
    expect(normalizeRegistryUrl('https://r.dev/npm/')).toBe(
      'https://r.dev/npm/',
    )
  })
})

describe('createUniverse', () => {
  it('writes the config, scratch area, and a first commit', async () => {
    const universe = await makeUniverse({
      scope: '@acme',
      registry: 'https://registry.example.com',
    })
    const config = JSON.parse(
      await readFile(join(universe.root, 'ashlar.universe.json'), 'utf8'),
    )
    expect(config).toEqual({
      scope: '@acme',
      registries: { '@acme': 'https://registry.example.com/' },
      env: '@ashlar/env-test@1.0.0',
      publish: 'on-ship',
    })
    const log = await realExec('git', ['log', '--format=%s', '--name-only'], {
      cwd: universe.root,
    })
    expect(log.stdout).toContain('Create universe @acme')
    expect(log.stdout).toContain('_scratch/.gitkeep')
    expect(log.stdout).toContain('README.md')
  })

  it('refuses a directory that already has files', async () => {
    hermeticGit()
    const dir = await tempDir()
    await writeFile(join(dir, 'notes.txt'), 'mine')
    await expect(
      createUniverse({
        dir,
        scope: '@acme',
        registry: 'https://registry.example.com',
        env: 'e@1.0.0',
        exec: realExec,
      }),
    ).rejects.toThrow('already has files in it')
  })

  it('leaves the directory as it was when the commit fails', async () => {
    hermeticGit()
    const parent = await tempDir()
    const failingCommit: Exec = async (command, args, opts) =>
      args.includes('commit')
        ? { code: 1, stdout: '', stderr: 'gpg failed to sign the data' }
        : realExec(command, args, opts)
    const create = (dir: string, exec: Exec) =>
      createUniverse({
        dir,
        scope: '@acme',
        registry: 'https://registry.example.com',
        env: 'e@1.0.0',
        exec,
      })

    await expect(create(join(parent, 'new'), failingCommit)).rejects.toThrow(
      'gpg failed',
    )
    await expect(access(join(parent, 'new'))).rejects.toThrow()

    await mkdir(join(parent, 'empty'))
    await expect(create(join(parent, 'empty'), failingCommit)).rejects.toThrow(
      'gpg failed',
    )
    expect(await readdir(join(parent, 'empty'))).toEqual([])
    await create(join(parent, 'empty'), realExec)
  })

  it('rejects a bad scope before touching the disk', async () => {
    const dir = join(await tempDir(), 'u')
    await expect(
      createUniverse({
        dir,
        scope: 'pb',
        registry: 'https://registry.example.com',
        env: 'e@1',
        exec: realExec,
      }),
    ).rejects.toThrow('not an npm scope')
  })
})

describe('createUniverse with an identity', () => {
  it('sets it on the new repo only and commits with it', async () => {
    hermeticGit()
    const universe = await createUniverse({
      dir: join(await tempDir(), 'u'),
      scope: '@acme',
      registry: 'https://registry.example.com',
      env: 'e@1.0.0',
      exec: realExec,
      identity: { name: 'Ada Example', email: 'ada@example.com' },
    })
    const local = await realExec('git', ['config', '--local', 'user.email'], {
      cwd: universe.root,
    })
    expect(local.stdout.trim()).toBe('ada@example.com')
  })
})

describe('cloneUniverse', () => {
  it('clones an existing universe from its git remote', async () => {
    const origin = await makeUniverse({ scope: '@acme', libraries: ['ui'] })
    const dir = join(await tempDir(), 'clone')
    const universe = await cloneUniverse({
      url: origin.root,
      dir,
      exec: realExec,
    })
    expect(universe.root).toBe(dir)
    expect(universe.config.scope).toBe('@acme')
    expect(await isUniverse(join(dir))).toBe(true)
  })

  it('removes the clone when the repo is not a universe', async () => {
    hermeticGit()
    const plain = await tempDir()
    await realExec('git', ['init', '--quiet'], { cwd: plain })
    await writeFile(join(plain, 'README.md'), 'not a universe')
    await realExec('git', ['add', '.'], { cwd: plain })
    await realExec('git', ['commit', '--quiet', '-m', 'x'], { cwd: plain })
    const dir = join(await tempDir(), 'clone')
    await expect(
      cloneUniverse({ url: plain, dir, exec: realExec }),
    ).rejects.toThrow('is not an Ashlar universe')
    await expect(access(dir)).rejects.toThrow()
  })

  it('refuses a directory that already has files', async () => {
    const origin = await makeUniverse()
    const dir = await tempDir()
    await writeFile(join(dir, 'notes.txt'), 'mine')
    await expect(
      cloneUniverse({ url: origin.root, dir, exec: realExec }),
    ).rejects.toThrow('already has files in it')
  })
})

describe('findUniverseRoot', () => {
  it('walks up from a nested directory', async () => {
    const universe = await makeUniverse()
    const nested = join(universe.root, 'a', 'b')
    await mkdir(nested, { recursive: true })
    expect(await findUniverseRoot(nested)).toBe(universe.root)
  })

  it('finds nothing outside a universe', async () => {
    expect(await findUniverseRoot(await tempDir())).toBeUndefined()
  })
})

describe('resolveUniverse', () => {
  it('uses the universe the cwd is in first', async () => {
    const here = await makeUniverse({ scope: '@here' })
    const configured = await makeUniverse({ scope: '@there' })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: configured.root })
    const universe = await resolveUniverse({ cwd: here.root, configDir })
    expect(universe.config.scope).toBe('@here')
  })

  it('falls back to the universe in the user config', async () => {
    const configured = await makeUniverse({ scope: '@there' })
    const configDir = await tempDir()
    await updateUserConfig(configDir, { universe: configured.root })
    const universe = await resolveUniverse({ cwd: await tempDir(), configDir })
    expect(universe.root).toBe(configured.root)
  })

  it('says to run setup when there is none', async () => {
    await expect(
      resolveUniverse({ cwd: await tempDir(), configDir: await tempDir() }),
    ).rejects.toThrow('Run `ash setup`')
  })

  it('says the configured universe is gone', async () => {
    const configDir = await tempDir()
    const gone = join(await tempDir(), 'gone')
    await updateUserConfig(configDir, { universe: gone })
    await expect(
      resolveUniverse({ cwd: await tempDir(), configDir }),
    ).rejects.toThrow(`points at ${gone}, which is not a universe any more`)
  })
})

describe('loadUniverse', () => {
  it('loads exactly the directory it is given', async () => {
    const universe = await makeUniverse()
    expect((await loadUniverse(universe.root)).config.scope).toBe('@test')
    await expect(loadUniverse(join(universe.root, '_scratch'))).rejects.toThrow(
      'is not a universe',
    )
  })
})
