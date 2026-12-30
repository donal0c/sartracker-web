// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkRetiredTrack } from '../../scripts/team-smoke/checks/team-mission.mjs'

describe('team mission continues after the retired track check [DON-323]', () => {
  let directory: string
  let source: string
  const saved = { retired_at: null, revision_sequence: 2, events: 1 }
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'gpx-smoke-'))
    source = path.join(directory, 'track.gpx')
    await writeFile(source, 'original')
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  /** Run with the real fixture move and a simulated desktop boundary. */
  async function check(restore: () => Promise<typeof saved>, close = vi.fn(async () => {})) {
    const findings: string[] = []
    const notes: string[] = []
    const missing = await checkRetiredTrack({ source, revision: 2, restore, close, findings, notes })
    expect(close).toHaveBeenCalledOnce()
    return { findings, notes, missing }
  }

  it('records failed UI waits and failed audit checks, leaves the original in place and continues', async () => {
    for (const restore of [
      async () => { throw Object.assign(new Error('Restore button missing'), { name: 'TimeoutError' }) },
      async () => ({ ...saved, events: 0 }),
      async () => ({ ...saved, revision_sequence: 3 }),
    ]) {
      const { findings, notes } = await check(restore)
      expect(findings).toEqual([expect.stringContaining('DON-323')])
      expect(notes).toEqual([])
      expect(await readFile(source, 'utf8')).toBe('original')
      expect(await readdir(directory)).toEqual(['track.gpx'])
    }
  })

  it('only credits a verified restore, with the original absent during the check', async () => {
    const result = await check(async () => {
      await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
      return saved
    })
    expect(result.notes).toEqual([expect.stringContaining('DON-323')])
    expect(result.findings).toEqual([])
    expect(result.missing).toBeNull()
    expect(await readFile(source, 'utf8')).toBe('original')
  })

  it('reports a tool failure separately and restores the file even when closing fails', async () => {
    const result = await check(async () => { throw new Error('driver disconnected') },
      vi.fn(async () => { throw new Error('panel closed') }))
    expect(result.missing).toContain('driver disconnected')
    expect(result.missing).toContain('panel closed')
    expect(result.findings).toEqual([])
    expect(await readFile(source, 'utf8')).toBe('original')
  })

  it('never overwrites another file and keeps the failed audit finding on cleanup conflict', async () => {
    const result = await check(async () => {
      await writeFile(source, 'new file')
      return { ...saved, events: 2 }
    })
    expect(result.findings).toHaveLength(1)
    expect(result.missing).toContain('EEXIST')
    expect(await readFile(source, 'utf8')).toBe('new file')
    const backup = (await readdir(directory)).find((item) => item !== 'track.gpx')!
    expect(await readFile(path.join(directory, backup, 'original'), 'utf8')).toBe('original')
  })
})
