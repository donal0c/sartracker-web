import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
type Row = Readonly<Record<string, unknown>>
type Store = {
  createMission(input: Row): Promise<{ id: string }>
  finishMission(id: string): Promise<Row>
  finalizeMission(id: string, custody: Row): Promise<{ mission: Row; archive: Row }>
  unlockFinalizedMission(input: Row): Promise<Row>
  listMissionArchives(id: string): Promise<readonly Row[]>
  readMissionReview(input: Row): Promise<Row>
  listMissionEvents(id: string): Promise<readonly { event_type: string; details_json: string }[]>
  getMission(id: string): Promise<Row>
  recordIngestEvidenceLoss(input: Row): Promise<Row>
  acknowledgeIngestEvidenceLoss(input: Row): Promise<Row>
  prepareClose(): Promise<void>
  close(): void
}
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: Row): Store
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))
const { projectArchiveResult } = require('../../electron/mission-archive-ipc.cjs') as {
  projectArchiveResult(archive: Row): Row
}

const ADMIN = 'Duty Admin'
const custody = {
  passphrase: 'Four calm words 2026!',
  recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
}
// The unlock form has always accepted 4,000 bytes. These are its longest reasons.
const LONGEST = [
  ['plain', 'r'.repeat(4_000)],
  ['accented', 'é'.repeat(2_000)],
  ['multi-line', `${'line of text\n'.repeat(300)}end`],
] as const

describe('the longest reason an admin may save', () => {
  let directory: string
  let store: Store
  const open = () => createElectronMissionStore({ userDataPath: directory, readAdminRoster: async () => [ADMIN] })
  const close = async () => {
    await store.prepareClose()
    store.close()
  }

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'sar-correction-reason-'))
    store = open()
  })
  afterEach(async () => {
    await close()
    rmSync(directory, { recursive: true, force: true })
  })

  it.each(LONGEST)('locks again, lists and reviews a search reopened with a long %s reason', async (_kind, reason) => {
    const mission = await store.createMission({ name: 'Synthetic long reason' })
    await store.finishMission(mission.id)
    const first = await store.finalizeMission(mission.id, custody)
    await store.unlockFinalizedMission({ mission_id: mission.id, admin_name: ADMIN, reason })

    // As left by an earlier version: already reopened, then the app restarted.
    await close()
    store = open()
    const relocked = await store.finalizeMission(mission.id, custody)

    expect(relocked.mission).toMatchObject({ status: 'finalized' })
    expect(projectArchiveResult(relocked.archive)).toMatchObject({
      status: 'verified', previous_archive_id: first.archive.id, supplement_authority: ADMIN, supplement_reason: reason,
    })
    const listed = (await store.listMissionArchives(mission.id)).map(projectArchiveResult)
    expect(listed.filter((archive) => archive.supplement_reason === reason)).toHaveLength(1)
    await expect(store.readMissionReview({ missionId: mission.id, includeTelemetry: false, auditLimit: 100 })).resolves.toBeDefined()
    const unlock = (await store.listMissionEvents(mission.id)).find((event) => event.event_type === 'mission_unlocked')
    expect(JSON.parse(unlock!.details_json)).toMatchObject({ admin_name: ADMIN, reason })
    // The chain itself stays usable, not only its newest link.
    await expect(store.unlockFinalizedMission({ mission_id: mission.id, admin_name: ADMIN, reason: 'Second correction.' }))
      .resolves.toMatchObject({ status: 'finished' })
  }, 120_000)

  it.each([['plain', 'r'.repeat(4_001)], ['accented', 'é'.repeat(2_001)]])(
    'still refuses a %s reason over the limit before anything is reopened', async (_kind, reason) => {
      const mission = await store.createMission({ name: 'Synthetic over limit' })
      await store.finishMission(mission.id)
      await store.finalizeMission(mission.id, custody)
      await expect(store.unlockFinalizedMission({ mission_id: mission.id, admin_name: ADMIN, reason })).rejects.toThrow(/reason is invalid/iu)
      await expect(store.getMission(mission.id)).resolves.toMatchObject({ status: 'finalized' })
    }, 60_000)

  it.each([['plain', 'r'], ['accented', 'é'], ['quoted', '"'], ['multi-line', 'a\n']])(
    'honours an evidence-loss record with the longest %s reason', async (_kind, text) => {
      const reason = `${text.repeat(2_000).slice(0, 1_999)}.`
      const mission = await store.createMission({ name: 'Synthetic evidence loss' })
      await store.recordIngestEvidenceLoss({ mission_id: mission.id, reason: 'renderer_pending_evidence_lost' })
      await store.finishMission(mission.id)
      await expect(store.acknowledgeIngestEvidenceLoss({ mission_id: mission.id, reason }))
        .resolves.toMatchObject({ acknowledgedLoss: { adminName: ADMIN, reason } })
      await expect(store.finalizeMission(mission.id, custody)).resolves.toMatchObject({ mission: { status: 'finalized' } })
    }, 60_000)
})
