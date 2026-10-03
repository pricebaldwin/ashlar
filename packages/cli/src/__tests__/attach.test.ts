import { AshError } from '@ashlar/core'
import { tempDir } from '@ashlar/core/testing'
import { describe, expect, it } from 'vitest'
import { realAttach } from '../attach.ts'

const node = (code: string, cwd: string) =>
  realAttach(process.execPath, ['-e', code], { cwd })

describe('realAttach', () => {
  it("returns the program's exit code, or 128 plus the signal that ended it", async () => {
    const cwd = await tempDir()
    expect(await node('process.exit(3)', cwd)).toEqual({
      code: 3,
      stopped: false,
    })
    expect(await node("process.kill(process.pid, 'SIGTERM')", cwd)).toEqual({
      code: 143,
      stopped: false,
    })
  })

  it('passes a signal to ash on to the program, and lets go of it after', async () => {
    const before = process.listenerCount('SIGTERM')
    const running = node('setInterval(() => {}, 1000)', await tempDir())
    expect(process.listenerCount('SIGTERM')).toBe(before + 1)
    process.emit('SIGTERM')
    expect(await running).toEqual({ code: 143, stopped: true })
    expect(process.listenerCount('SIGTERM')).toBe(before)
  })

  it('fails as expected when the program is not there', async () => {
    const cwd = await tempDir()
    const missing = realAttach('./no-such-program', [], { cwd })
    await expect(missing).rejects.toThrow(AshError)
    await expect(missing).rejects.toThrow(
      'could not run ./no-such-program: not found',
    )
  })
})
