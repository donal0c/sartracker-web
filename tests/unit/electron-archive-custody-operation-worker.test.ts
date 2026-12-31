import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startArchiveCustodyOperation } = require('../../electron/archive-custody-operation-runner.cjs') as {
  startArchiveCustodyOperation: (input: Record<string, unknown>) => Promise<Record<string, unknown>> & {
    readonly workerExited: Promise<void>
    readonly cancel: () => void
    readonly prepareClose: () => Promise<void>
  }
}

const faultWorkerPath = path.join(__dirname, 'fixtures/archive-custody-fault-worker.cjs')
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function projectIdentity(filePath: string) {
  const stat = lstatSync(filePath, { bigint: true })
  return {
    changedTimeNanoseconds: stat.ctimeNs.toString(),
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    linkCount: Number(stat.nlink),
    modifiedTimeNanoseconds: stat.mtimeNs.toString(),
    sizeBytes: Number(stat.size),
  }
}

async function createFixture(content = Buffer.from('sealed mission archive bytes')) {
  const root = await mkdtemp(path.join(tmpdir(), 'sartracker-custody-operation-'))
  roots.push(root)
  const creationOperationId = randomUUID()
  const archiveId = randomUUID()
  const stagingRelativePath = `.staging/${creationOperationId}/${archiveId}.sararch.tmp`
  const finalRelativePath = `${archiveId}.sararch`
  const sourcePath = path.join(root, stagingRelativePath)
  const targetPath = path.join(root, finalRelativePath)
  mkdirSync(path.dirname(sourcePath), { recursive: true, mode: 0o700 })
  writeFileSync(sourcePath, content, { mode: 0o600 })
  const expectedFileIdentity = projectIdentity(sourcePath)
  const expectedCiphertextSha256 = createHash('sha256').update(content).digest('hex')
  const ticket = {
    protocolVersion: 1,
    maintenanceOperationId: randomUUID(),
    creationOperationId,
    journalRevision: 2,
    action: 'publish',
    archiveDirectory: root,
    sourceRelativePath: stagingRelativePath,
    targetRelativePath: finalRelativePath,
    stagingRelativePath,
    finalRelativePath,
    expectedSizeBytes: content.length,
    expectedCiphertextSha256,
    expectedFileIdentity,
  }
  return { root, sourcePath, targetPath, ticket, content, creationOperationId, archiveId }
}

/** Issues the quarantine that follows a publish which never created the final file. */
function unpublishedQuarantineTicket(fixture: Awaited<ReturnType<typeof createFixture>>) {
  return {
    ...fixture.ticket,
    maintenanceOperationId: randomUUID(),
    journalRevision: 3,
    action: 'quarantine',
    sourceRelativePath: fixture.ticket.finalRelativePath,
    targetRelativePath: `quarantine/orphan-${randomUUID()}/${fixture.archiveId}.sararch`,
  }
}

async function run(ticket: Record<string, unknown>, input: Record<string, unknown> = {}) {
  const operation = startArchiveCustodyOperation({ ticket, ...input })
  const result = await operation
  await operation.workerExited
  return result
}

/** Runs the real worker while one filesystem boundary is controlled by the fault fixture. */
function startWithFault(ticket: Record<string, unknown>, fault: string, input: Record<string, unknown> = {}) {
  process.env.SARTRACKER_TEST_CUSTODY_FAULT = fault
  try {
    return startArchiveCustodyOperation({ ticket, workerPath: faultWorkerPath, ...input })
  } finally {
    delete process.env.SARTRACKER_TEST_CUSTODY_FAULT
  }
}

describe('archive custody operation worker', () => {
  it('publishes with no overwrite, exact byte proof, restrictive permissions, and durable parents', async () => {
    const fixture = await createFixture()
    const siblingOperation = path.join(fixture.root, '.staging', randomUUID())
    mkdirSync(siblingOperation, { mode: 0o700 })
    const progress: Array<Record<string, unknown>> = []
    const result = await run(fixture.ticket, {
      onProgress: (entry: Record<string, unknown>) => progress.push(entry),
    })

    expect(result).toMatchObject({
      type: 'complete',
      outcome: 'moved',
      sourceIdentity: null,
      directoriesSynced: true,
    })
    expect(existsSync(fixture.sourcePath)).toBe(false)
    expect(existsSync(path.dirname(fixture.sourcePath))).toBe(false)
    expect(existsSync(path.join(fixture.root, '.staging'))).toBe(true)
    expect(existsSync(siblingOperation)).toBe(true)
    expect(readFileSync(fixture.targetPath)).toEqual(fixture.content)
    expect(statSync(fixture.targetPath).mode & 0o777).toBe(0o600)
    expect(statSync(fixture.root).mode & 0o777).toBe(0o700)
    expect(progress.map((entry) => entry.phase)).toEqual(
      expect.arrayContaining(['inspect', 'hash', 'transfer', 'cleanup', 'sync']),
    )
  })

  it('validates an already-published target and safely completes an interrupted link', async () => {
    const targetOnly = await createFixture()
    linkSync(targetOnly.sourcePath, targetOnly.targetPath)
    unlinkSync(targetOnly.sourcePath)
    expect(existsSync(path.dirname(targetOnly.sourcePath))).toBe(true)
    const resumedTarget = await run({
      ...targetOnly.ticket,
      maintenanceOperationId: randomUUID(),
    })
    expect(resumedTarget).toMatchObject({ outcome: 'target_only', sourceIdentity: null })
    expect(existsSync(path.dirname(targetOnly.sourcePath))).toBe(false)

    const interrupted = await createFixture()
    linkSync(interrupted.sourcePath, interrupted.targetPath)
    expect(statSync(interrupted.sourcePath).nlink).toBe(2)
    const completed = await run(interrupted.ticket)
    expect(completed).toMatchObject({ outcome: 'moved', sourceIdentity: null })
    expect(existsSync(interrupted.sourcePath)).toBe(false)
    expect(statSync(interrupted.targetPath).nlink).toBe(1)
    expect(readFileSync(interrupted.targetPath)).toEqual(interrupted.content)
  })

  it('preserves two different files and never overwrites the target', async () => {
    const fixture = await createFixture()
    writeFileSync(fixture.targetPath, 'different archive', { mode: 0o600 })
    const result = await run(fixture.ticket)

    expect(result).toMatchObject({ outcome: 'both_present' })
    expect(readFileSync(fixture.sourcePath)).toEqual(fixture.content)
    expect(readFileSync(fixture.targetPath, 'utf8')).toBe('different archive')
  })

  it('never removes or publishes across unexpected operation-directory entries', async () => {
    const sourceOnly = await createFixture()
    const sourceUnexpected = path.join(path.dirname(sourceOnly.sourcePath), 'unexpected.txt')
    writeFileSync(sourceUnexpected, 'preserve me', { mode: 0o600 })
    await expect(run(sourceOnly.ticket)).resolves.toMatchObject({ outcome: 'changed' })
    expect(readFileSync(sourceOnly.sourcePath)).toEqual(sourceOnly.content)
    expect(readFileSync(sourceUnexpected, 'utf8')).toBe('preserve me')
    expect(existsSync(sourceOnly.targetPath)).toBe(false)

    const targetOnly = await createFixture()
    linkSync(targetOnly.sourcePath, targetOnly.targetPath)
    unlinkSync(targetOnly.sourcePath)
    const targetUnexpected = path.join(path.dirname(targetOnly.sourcePath), 'unexpected.txt')
    writeFileSync(targetUnexpected, 'preserve me', { mode: 0o600 })
    await expect(run(targetOnly.ticket)).resolves.toMatchObject({ outcome: 'changed' })
    expect(readFileSync(targetOnly.targetPath)).toEqual(targetOnly.content)
    expect(readFileSync(targetUnexpected, 'utf8')).toBe('preserve me')
    expect(existsSync(path.dirname(targetOnly.sourcePath))).toBe(true)
  })

  it('closes missing and changed source states without publishing', async () => {
    const missing = await createFixture()
    await rm(missing.sourcePath)
    await expect(run(missing.ticket)).resolves.toMatchObject({ outcome: 'neither_present' })

    const substituted = await createFixture()
    writeFileSync(substituted.sourcePath, 'substituted bytes', { mode: 0o600 })
    await expect(run(substituted.ticket)).resolves.toMatchObject({ outcome: 'changed' })
    expect(existsSync(substituted.targetPath)).toBe(false)

    const corrupt = await createFixture(Buffer.from('same-size-content'))
    writeFileSync(corrupt.sourcePath, Buffer.from('wrong-size-bytes!'), { mode: 0o600 })
    expect(statSync(corrupt.sourcePath).size).toBe(corrupt.content.length)
    await expect(run(corrupt.ticket)).resolves.toMatchObject({ outcome: 'changed' })
    expect(existsSync(corrupt.targetPath)).toBe(false)
  })

  it('rejects symlink ancestors, symlink files, hardlinks, and non-regular files', async () => {
    const ancestor = await createFixture()
    const outside = await mkdtemp(path.join(tmpdir(), 'sartracker-custody-outside-'))
    roots.push(outside)
    await rm(path.join(ancestor.root, '.staging'), { recursive: true })
    symlinkSync(outside, path.join(ancestor.root, '.staging'))
    await expect(run(ancestor.ticket)).resolves.toMatchObject({ outcome: 'not_regular' })

    const finalSymlink = await createFixture()
    symlinkSync(finalSymlink.sourcePath, finalSymlink.targetPath)
    await expect(run(finalSymlink.ticket)).resolves.toMatchObject({ outcome: 'not_regular' })
    expect(readFileSync(finalSymlink.sourcePath)).toEqual(finalSymlink.content)

    const hardlinked = await createFixture()
    linkSync(hardlinked.sourcePath, path.join(hardlinked.root, 'extra-link'))
    await expect(run(hardlinked.ticket)).resolves.toMatchObject({ outcome: 'not_regular' })
    expect(existsSync(hardlinked.targetPath)).toBe(false)

    const directorySource = await createFixture()
    await rm(directorySource.sourcePath)
    mkdirSync(directorySource.sourcePath)
    await expect(run(directorySource.ticket)).resolves.toMatchObject({ outcome: 'not_regular' })
  })

  it('quarantines only the journalled final file and handles target-only recovery', async () => {
    const fixture = await createFixture()
    await run(fixture.ticket)
    const quarantineId = randomUUID()
    const quarantineRelativePath = `quarantine/orphan-${quarantineId}/${fixture.archiveId}.sararch`
    const quarantineTicket = {
      ...fixture.ticket,
      maintenanceOperationId: randomUUID(),
      journalRevision: 3,
      action: 'quarantine',
      sourceRelativePath: fixture.ticket.finalRelativePath,
      targetRelativePath: quarantineRelativePath,
    }
    const quarantined = await run(quarantineTicket)
    const quarantinePath = path.join(fixture.root, quarantineRelativePath)
    expect(quarantined).toMatchObject({ outcome: 'moved', sourceIdentity: null })
    expect(existsSync(fixture.targetPath)).toBe(false)
    expect(readFileSync(quarantinePath)).toEqual(fixture.content)
    expect(statSync(path.dirname(quarantinePath)).mode & 0o777).toBe(0o700)

    await expect(run({
      ...quarantineTicket,
      maintenanceOperationId: randomUUID(),
    })).resolves.toMatchObject({ outcome: 'target_only' })
  })

  it.each(['staging only', 'staging and final'])(
    'proves an unpublished archive held at %s and leaves it untouched on every drive [audit B7]', async (names) => {
      const fixture = await createFixture()
      if (names === 'staging and final') linkSync(fixture.sourcePath, fixture.targetPath)
      const before = projectIdentity(fixture.sourcePath)
      const quarantineTicket = unpublishedQuarantineTicket(fixture)
      const progress: string[] = []
      const retained = { outcome: 'staging_retained', sourceIdentity: before, targetIdentity: null }
      await expect(run(quarantineTicket, {
        onProgress: (entry: { phase: string }) => progress.push(entry.phase),
      })).resolves.toMatchObject(retained)
      expect(progress).toEqual(['preflight', 'inspect', 'hash', 'sync'])
      // Running again after an interruption, or without hard links, reaches the same result.
      await expect(startWithFault({
        ...quarantineTicket, maintenanceOperationId: randomUUID(),
      }, 'refuse-links')).resolves.toMatchObject(retained)
      expect(projectIdentity(fixture.sourcePath)).toEqual(before)
      expect(readFileSync(fixture.sourcePath)).toEqual(fixture.content)
      expect(existsSync(fixture.targetPath)).toBe(names === 'staging and final')
      expect(existsSync(path.join(fixture.root, 'quarantine'))).toBe(false)
    },
  )

  it('reports a file that appears at the final path while staging is proven [audit B7]', async () => {
    const fixture = await createFixture()
    await expect(startWithFault(unpublishedQuarantineTicket(fixture), 'occupy-final-during-directory-sync'))
      .resolves.toMatchObject({ outcome: 'changed', sourceIdentity: null, targetIdentity: null })
    expect(readFileSync(fixture.sourcePath)).toEqual(fixture.content)
    expect(readFileSync(fixture.targetPath, 'utf8')).toBe('unrelated file')
  })

  it.each([
    ['changed bytes', 'changed'],
    ['a replacement file', 'changed'],
    ['an unexpected neighbour', 'changed'],
    ['a second hard link', 'not_regular'],
    ['a symbolic link', 'not_regular'],
  ])('preserves an unproven staging file with %s in place [audit B7]', async (damage, outcome) => {
    const fixture = await createFixture()
    if (damage === 'changed bytes') {
      const { atime, mtime } = statSync(fixture.sourcePath)
      writeFileSync(fixture.sourcePath, Buffer.alloc(fixture.content.length, 1))
      utimesSync(fixture.sourcePath, atime, mtime)
    }
    if (damage === 'a replacement file') {
      renameSync(fixture.sourcePath, path.join(fixture.root, 'original'))
      writeFileSync(fixture.sourcePath, fixture.content, { mode: 0o600 })
    }
    if (damage === 'an unexpected neighbour') {
      writeFileSync(path.join(path.dirname(fixture.sourcePath), 'unexpected.txt'), 'preserve me')
    }
    if (damage === 'a second hard link') {
      linkSync(fixture.sourcePath, path.join(fixture.root, 'extra-link'))
    }
    if (damage === 'a symbolic link') {
      renameSync(fixture.sourcePath, path.join(fixture.root, 'original'))
      symlinkSync(path.join(fixture.root, 'original'), fixture.sourcePath)
    }
    const before = lstatSync(fixture.sourcePath, { bigint: true })
    const quarantineTicket = unpublishedQuarantineTicket(fixture)

    await expect(run(quarantineTicket)).resolves.toMatchObject({
      outcome, sourceIdentity: null, targetIdentity: null,
    })
    expect(lstatSync(fixture.sourcePath, { bigint: true }).ino).toBe(before.ino)
    expect(existsSync(path.join(fixture.root, quarantineTicket.targetRelativePath))).toBe(false)
  })

  it.each([
    ['changed bytes', 'changed'],
    ['an unrelated file at the quarantine path', 'changed'],
    ['an unexpected neighbour', 'changed'],
    ['a third hard link', 'not_regular'],
  ])('leaves both names of an interrupted publish in place with %s [audit B7]', async (damage, outcome) => {
    const fixture = await createFixture()
    linkSync(fixture.sourcePath, fixture.targetPath)
    const quarantineTicket = unpublishedQuarantineTicket(fixture)
    const quarantinePath = path.join(fixture.root, quarantineTicket.targetRelativePath)
    if (damage === 'changed bytes') {
      const { atime, mtime } = statSync(fixture.sourcePath)
      writeFileSync(fixture.sourcePath, Buffer.alloc(fixture.content.length, 1))
      utimesSync(fixture.sourcePath, atime, mtime)
      // Restore the exact recorded time, so only the byte proof can notice the change.
      const { modifiedTimeNanoseconds } = projectIdentity(fixture.sourcePath)
      Object.assign(quarantineTicket, {
        expectedFileIdentity: { ...fixture.ticket.expectedFileIdentity, modifiedTimeNanoseconds },
      })
    }
    if (damage === 'an unrelated file at the quarantine path') {
      mkdirSync(path.dirname(quarantinePath), { recursive: true, mode: 0o700 })
      writeFileSync(quarantinePath, 'unrelated file', { mode: 0o600 })
    }
    if (damage === 'an unexpected neighbour') {
      writeFileSync(path.join(path.dirname(fixture.sourcePath), 'unexpected.txt'), 'preserve me')
    }
    if (damage === 'a third hard link') linkSync(fixture.sourcePath, path.join(fixture.root, 'extra-link'))

    await expect(run(quarantineTicket)).resolves.toMatchObject({
      outcome, sourceIdentity: null, targetIdentity: null,
    })
    expect(statSync(fixture.sourcePath).ino).toBe(statSync(fixture.targetPath).ino)
    expect(existsSync(quarantinePath)).toBe(damage === 'an unrelated file at the quarantine path')
  })

  it('never removes a file that replaces staging while an interrupted publish is proven [audit B7]', async () => {
    const fixture = await createFixture()
    linkSync(fixture.sourcePath, fixture.targetPath)
    const quarantineTicket = unpublishedQuarantineTicket(fixture)
    await expect(startWithFault(quarantineTicket, 'replace-staging-during-directory-sync'))
      .resolves.toMatchObject({ outcome: 'changed' })
    expect(readFileSync(fixture.sourcePath, 'utf8')).toBe('unrelated file')
    expect(readFileSync(fixture.targetPath)).toEqual(fixture.content)
    expect(existsSync(path.join(fixture.root, quarantineTicket.targetRelativePath))).toBe(false)
  })

  it.each([
    ['nothing', 'moved'],
    ['an unexpected neighbour', 'changed'],
    ['a separate staging file', 'changed'],
    ['a symbolic-link directory', 'not_regular'],
  ])('checks a leftover staging folder holding %s before moving the final file [audit B7]', async (contents, outcome) => {
    const fixture = await createFixture()
    const stopped = startWithFault(fixture.ticket, 'die-before-directory-cleanup')
    await expect(stopped).rejects.toThrow()
    await stopped.workerExited
    const operationDirectory = path.dirname(fixture.sourcePath)
    let survivor: string | null = null
    if (contents === 'an unexpected neighbour') survivor = path.join(operationDirectory, 'unexpected.txt')
    if (contents === 'a separate staging file') survivor = fixture.sourcePath
    if (contents === 'a symbolic-link directory') {
      const outside = await mkdtemp(path.join(tmpdir(), 'sartracker-custody-outside-'))
      roots.push(outside)
      await rm(operationDirectory, { recursive: true })
      symlinkSync(outside, operationDirectory)
      survivor = path.join(outside, 'unexpected.txt')
    }
    if (survivor !== null) writeFileSync(survivor, 'preserve me', { mode: 0o600 })

    const quarantineTicket = unpublishedQuarantineTicket(fixture)
    await expect(run(quarantineTicket)).resolves.toMatchObject({ outcome })
    if (survivor === null) {
      expect(existsSync(fixture.targetPath)).toBe(false)
    } else {
      expect(readFileSync(survivor, 'utf8')).toBe('preserve me')
      expect(readFileSync(fixture.targetPath)).toEqual(fixture.content)
      expect(existsSync(path.join(fixture.root, quarantineTicket.targetRelativePath))).toBe(false)
    }
  })

  it.each([
    ['replace', 'changed', 'unrelated file'],
    ['remove', 'changed', null],
    ['rewrite', 'changed', 'unrelated file'],
    ['expose', 'not_regular', 'sealed mission archive bytes'],
  ])('does not certify a kept staging file after a %s during the final sync [audit B7]', async (
    damage, outcome, remaining,
  ) => {
    const fixture = await createFixture()
    const quarantineTicket = unpublishedQuarantineTicket(fixture)
    await expect(startWithFault(
      quarantineTicket, `${damage}-staging-during-directory-sync`,
    )).resolves.toMatchObject({ outcome, sourceIdentity: null, targetIdentity: null })
    expect(existsSync(fixture.sourcePath) ? readFileSync(fixture.sourcePath, 'utf8') : null).toBe(remaining)
    expect(existsSync(path.join(fixture.root, quarantineTicket.targetRelativePath))).toBe(false)
  })

  it.each(['hash', 'directory-sync'])(
    'does not certify a kept staging file rewritten at the same size and time during the %s [audit B7]',
    async (moment) => {
      const fixture = await createFixture()
      // A whole-second time can be restored exactly, so only the change time shows the rewrite.
      utimesSync(fixture.sourcePath, 1_700_000_000, 1_700_000_000)
      const quarantineTicket = {
        ...unpublishedQuarantineTicket(fixture),
        expectedFileIdentity: projectIdentity(fixture.sourcePath),
      }
      await expect(startWithFault(quarantineTicket, `rewrite-same-size-during-${moment}`))
        .resolves.toMatchObject({ outcome: 'changed', sourceIdentity: null, targetIdentity: null })
      expect(projectIdentity(fixture.sourcePath)).toMatchObject({
        modifiedTimeNanoseconds: quarantineTicket.expectedFileIdentity.modifiedTimeNanoseconds,
        sizeBytes: fixture.content.length,
      })
      expect(readFileSync(fixture.sourcePath)).not.toEqual(fixture.content)
    },
  )

  it.each(['staging only', 'an interrupted publish'])(
    'never removes a file that replaces staging during the last check of %s [audit B7]', async (scenario) => {
      const fixture = await createFixture()
      if (scenario === 'an interrupted publish') linkSync(fixture.sourcePath, fixture.targetPath)
      const result = await startWithFault(
        unpublishedQuarantineTicket(fixture), 'replace-staging-during-final-target-check',
      )
      expect(readFileSync(fixture.sourcePath, 'utf8')).toBe('unrelated file')
      expect(readFileSync(path.join(fixture.root, 'moved-aside'))).toEqual(fixture.content)
      expect(result.outcome).toBe('changed')
    },
  )

  it('keeps the staging name when the final file of an interrupted publish is moved away [audit B7]', async () => {
    const fixture = await createFixture()
    linkSync(fixture.sourcePath, fixture.targetPath)
    await expect(startWithFault(
      unpublishedQuarantineTicket(fixture), 'move-linked-file-away-during-directory-sync',
    )).resolves.toMatchObject({ outcome: 'not_regular', sourceIdentity: null, targetIdentity: null })
    expect(readFileSync(fixture.sourcePath)).toEqual(fixture.content)
    expect(readFileSync(path.join(fixture.root, 'moved-away'))).toEqual(fixture.content)
  })

  it.each(['publish', 'quarantine'])(
    'never removes a file that replaces the %s destination straight after the link [audit B7]',
    async (action) => {
      const fixture = await createFixture()
      const ticket = action === 'publish' ? fixture.ticket : unpublishedQuarantineTicket(fixture)
      const source = path.join(fixture.root, ticket.sourceRelativePath)
      if (action === 'quarantine') {
        // Only a completed publish is moved, so its staging directory is already gone.
        renameSync(fixture.sourcePath, source)
        await rm(path.dirname(fixture.sourcePath), { recursive: true })
      }
      await expect(startWithFault(ticket, 'replace-target-after-link')).resolves.toMatchObject({
        outcome: 'not_regular', sourceIdentity: null, targetIdentity: null,
      })
      expect(readFileSync(source)).toEqual(fixture.content)
      expect(readFileSync(path.join(fixture.root, ticket.targetRelativePath), 'utf8')).toBe('unrelated file')
    },
  )

  it('reports a renamed staging file as a conflict, not a missing archive [audit B7]', async () => {
    const fixture = await createFixture()
    const renamed = path.join(path.dirname(fixture.sourcePath), 'renamed.tmp')
    renameSync(fixture.sourcePath, renamed)
    await expect(run(unpublishedQuarantineTicket(fixture))).resolves.toMatchObject({ outcome: 'changed' })
    expect(readFileSync(renamed)).toEqual(fixture.content)

    const missing = await createFixture()
    await rm(missing.sourcePath)
    await expect(run(unpublishedQuarantineTicket(missing))).resolves.toMatchObject({ outcome: 'neither_present' })
  })

  it.each([
    ['is restored after both other locations were found absent', 'restore-staging-after-absence-checks'],
    ['is moved back from the final path', 'return-final-to-staging-during-absence-checks'],
  ])('never reports a missing archive when the staging file %s [audit B7]', async (_scenario, fault) => {
    const fixture = await createFixture()
    renameSync(fixture.sourcePath, fault === 'restore-staging-after-absence-checks'
      ? path.join(fixture.root, 'moved-aside') : fixture.targetPath)
    const result = await startWithFault(unpublishedQuarantineTicket(fixture), fault)
    // The file did return, so the outcome below is about a file that exists.
    expect(readFileSync(fixture.sourcePath)).toEqual(fixture.content)
    expect(existsSync(fixture.targetPath)).toBe(false)
    expect(result).toMatchObject({ outcome: 'changed', sourceIdentity: null, targetIdentity: null })
  })

  it('keeps every byte when a publish is cancelled part-way through hashing [audit B7]', async () => {
    const fixture = await createFixture(randomBytes(12 * 1024 * 1024))
    const progress: Array<{ phase: string; completed: number; total: number }> = []
    const operation = startWithFault(fixture.ticket, 'hold-mid-hash', {
      cancelGraceMs: 5_000,
      onProgress: (entry: { phase: string; completed: number; total: number }) => {
        progress.push(entry)
        if (entry.phase === 'hash') operation.cancel()
      },
    })
    await expect(operation).rejects.toMatchObject({ code: 'ARCHIVE_CANCELLED' })
    await operation.workerExited
    const last = progress.at(-1)
    expect(last).toMatchObject({ phase: 'hash', total: fixture.content.length })
    expect(last?.completed).toBeLessThan(fixture.content.length)
    expect(existsSync(fixture.targetPath)).toBe(false)

    await expect(run(unpublishedQuarantineTicket(fixture)))
      .resolves.toMatchObject({ outcome: 'staging_retained' })
    expect(readFileSync(fixture.sourcePath).equals(fixture.content)).toBe(true)
  })

  it('removes only the exact abandoned staging directory without following internal symlinks', async () => {
    const fixture = await createFixture()
    const outside = await mkdtemp(path.join(tmpdir(), 'sartracker-custody-cleanup-outside-'))
    roots.push(outside)
    const outsideFile = path.join(outside, 'must-survive.txt')
    writeFileSync(outsideFile, 'survive')
    symlinkSync(outside, path.join(path.dirname(fixture.sourcePath), 'outside-link'))
    const cleanupTicket = {
      ...fixture.ticket,
      maintenanceOperationId: randomUUID(),
      journalRevision: 2,
      action: 'staging_cleanup',
      sourceRelativePath: `.staging/${fixture.creationOperationId}`,
      targetRelativePath: null,
      expectedSizeBytes: null,
      expectedCiphertextSha256: null,
      expectedFileIdentity: null,
    }

    await expect(run(cleanupTicket)).resolves.toMatchObject({ outcome: 'removed' })
    expect(existsSync(path.dirname(fixture.sourcePath))).toBe(false)
    expect(readFileSync(outsideFile, 'utf8')).toBe('survive')

    await expect(run({
      ...cleanupTicket,
      maintenanceOperationId: randomUUID(),
    })).resolves.toMatchObject({ outcome: 'source_absent' })
  })

  it('refuses staging cleanup whenever any final component exists', async () => {
    const fixture = await createFixture()
    writeFileSync(fixture.targetPath, fixture.content, { mode: 0o600 })
    const cleanupTicket = {
      ...fixture.ticket,
      maintenanceOperationId: randomUUID(),
      action: 'staging_cleanup',
      sourceRelativePath: `.staging/${fixture.creationOperationId}`,
      targetRelativePath: null,
      expectedSizeBytes: null,
      expectedCiphertextSha256: null,
      expectedFileIdentity: null,
    }
    await expect(run(cleanupTicket)).resolves.toMatchObject({ outcome: 'unexpected_final' })
    expect(existsSync(fixture.sourcePath)).toBe(true)
  })

  it('settles only absent-root staging cleanup as source_absent', async () => {
    const fixture = await createFixture()
    const cleanupTicket = {
      ...fixture.ticket,
      maintenanceOperationId: randomUUID(),
      action: 'staging_cleanup',
      sourceRelativePath: `.staging/${fixture.creationOperationId}`,
      targetRelativePath: null,
      expectedSizeBytes: null,
      expectedCiphertextSha256: null,
      expectedFileIdentity: null,
    }
    await rm(fixture.root, { recursive: true })
    await expect(run(cleanupTicket)).resolves.toMatchObject({
      outcome: 'source_absent',
      directoriesSynced: true,
    })

    for (const action of ['publish', 'quarantine']) {
      const targetRelativePath = action === 'publish'
        ? fixture.ticket.finalRelativePath
        : `quarantine/orphan-${randomUUID()}/${fixture.archiveId}.sararch`
      const operation = startArchiveCustodyOperation({
        ticket: {
          ...fixture.ticket,
          maintenanceOperationId: randomUUID(),
          journalRevision: 3,
          action,
          sourceRelativePath: action === 'publish'
            ? fixture.ticket.stagingRelativePath
            : fixture.ticket.finalRelativePath,
          targetRelativePath,
        },
        cancelGraceMs: 0,
      })
      await expect(operation).rejects.toThrow(/failed safely|without valid completion/i)
      await expect(operation.workerExited).resolves.toBeUndefined()
    }

    writeFileSync(fixture.root, 'not a directory', { mode: 0o600 })
    const nonDirectory = startArchiveCustodyOperation({
      ticket: { ...cleanupTicket, maintenanceOperationId: randomUUID() },
      cancelGraceMs: 0,
    })
    await expect(nonDirectory).rejects.toThrow(/failed safely|without valid completion/i)
    await expect(nonDirectory.workerExited).resolves.toBeUndefined()

    await rm(fixture.root)
    const outside = await mkdtemp(path.join(tmpdir(), 'sartracker-custody-root-target-'))
    roots.push(outside)
    symlinkSync(outside, fixture.root)
    const symlinkRoot = startArchiveCustodyOperation({
      ticket: { ...cleanupTicket, maintenanceOperationId: randomUUID() },
      cancelGraceMs: 0,
    })
    await expect(symlinkRoot).rejects.toThrow(/failed safely|without valid completion/i)
    await expect(symlinkRoot.workerExited).resolves.toBeUndefined()
  })

  it('cooperatively cancels a large hash before any custody link is created', async () => {
    const fixture = await createFixture(Buffer.alloc(1))
    truncateSync(fixture.sourcePath, 64 * 1024 * 1024)
    const contentHash = createHash('sha256')
    const zeroChunk = Buffer.alloc(1024 * 1024)
    for (let index = 0; index < 64; index += 1) contentHash.update(zeroChunk)
    const ticket = {
      ...fixture.ticket,
      expectedSizeBytes: 64 * 1024 * 1024,
      expectedCiphertextSha256: contentHash.digest('hex'),
      expectedFileIdentity: projectIdentity(fixture.sourcePath),
    }
    const operationHolder: {
      operation: ReturnType<typeof startArchiveCustodyOperation> | null
    } = { operation: null }
    const operation = startArchiveCustodyOperation({
      ticket,
      cancelGraceMs: 5_000,
      onProgress: (progress: Record<string, unknown>) => {
        if (progress.phase === 'hash') operationHolder.operation?.cancel()
      },
    })
    operationHolder.operation = operation

    await expect(operation).rejects.toMatchObject({
      name: 'AbortError',
      code: 'ARCHIVE_CANCELLED',
    })
    await expect(operation.workerExited).resolves.toBeUndefined()
    expect(existsSync(fixture.sourcePath)).toBe(true)
    expect(existsSync(fixture.targetPath)).toBe(false)
  })
})
