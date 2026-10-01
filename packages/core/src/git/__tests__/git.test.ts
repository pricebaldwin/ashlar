import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { realExec } from '../../exec/index.ts'
import { hermeticGit, tempDir } from '../../testing.ts'
import { readGitIdentity } from '../index.ts'

const IDENTITY_VARS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
]

describe('readGitIdentity', () => {
  beforeEach(hermeticGit)
  afterEach(hermeticGit)

  it('reads the identity git would commit with', async () => {
    expect(await readGitIdentity(realExec, await tempDir())).toEqual({
      name: 'Ashlar Test',
      email: 'test@ashlar.invalid',
    })
  })

  it('treats an identity git would only guess as missing', async () => {
    for (const name of IDENTITY_VARS) delete process.env[name]
    expect(await readGitIdentity(realExec, await tempDir())).toBeUndefined()
  })
})
