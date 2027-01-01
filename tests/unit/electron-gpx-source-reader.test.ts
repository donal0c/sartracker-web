import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  MAX_GPX_SOURCE_BYTES,
  readBoundedGpxSource,
} = require('../../electron/gpx-source-reader.cjs') as {
  readonly MAX_GPX_SOURCE_BYTES: number
  readonly readBoundedGpxSource: (sourcePath: string, watched?: boolean) => Promise<Buffer>
}

describe('bounded exact GPX source reads [DON-274]', () => {
  let root: string | null = null

  it('refuses watched bytes under a folder swapped for a link after listing [DON-536]', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gpx-swap-'))
    await mkdir(path.join(root, 'outside'))
    await writeFile(path.join(root, 'outside', 'track.gpx'), 'other')
    await symlink(path.join(root, 'outside'), path.join(root, 'area'), 'junction')
    await expect(readBoundedGpxSource(path.join(root, 'area', 'track.gpx'), true)).rejects.toThrow(/link/i)
  })

  afterEach(async () => {
    if (root !== null) await rm(root, { recursive: true, force: true })
    root = null
  })

  it('accepts the exact engineering ceiling and rejects the next byte without an unbounded read', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sartracker-gpx-source-bound-'))
    const acceptedPath = path.join(root, 'accepted.gpx')
    const rejectedPath = path.join(root, 'rejected.gpx')
    await writeFile(acceptedPath, Buffer.alloc(MAX_GPX_SOURCE_BYTES, 0x61))
    await writeFile(rejectedPath, Buffer.alloc(MAX_GPX_SOURCE_BYTES + 1, 0x61))

    await expect(readBoundedGpxSource(acceptedPath)).resolves.toHaveLength(MAX_GPX_SOURCE_BYTES)
    await expect(readBoundedGpxSource(rejectedPath)).rejects.toThrow(/8 MiB.*safety limit/i)
  })
})
