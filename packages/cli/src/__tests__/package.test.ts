import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { runAsh } from '../test-context.ts'

const read = async (path: string) =>
  JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))

// What CI installs to run ash. The packed tarball itself is checked by hand
// (README, "Release ash"): packing runs tsdown, which rewrites dist/.
describe('the published @ashlar/cli', () => {
  it('ships its bundle and needs only what the bundle leaves out', async () => {
    const cli = await read('../../package.json')
    expect(cli.private).toBeUndefined()
    expect(cli.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(cli.files).toEqual(['dist'])
    expect(cli.bin).toEqual({ ash: './dist/bin.mjs' })
    expect(cli.engines).toEqual({ node: '>=24' })
    expect(cli.scripts.prepack).toBe('tsdown')
    // The workspace packages are bundled, so an install never looks for
    // them; pnpm publishes their workspace:* at their versions.
    expect(
      Object.keys(cli.dependencies).filter((n) => n.startsWith('@ashlar/')),
    ).toEqual([])
    expect(cli.devDependencies['@ashlar/core']).toBe('workspace:*')
    expect((await read('../../../core/package.json')).version).toBeDefined()
  })

  it('says its version', async () => {
    const { version } = await read('../../package.json')
    const result = await runAsh(['--version'])
    expect(result.stdout).toBe(`${version}\n`)
  })
})
