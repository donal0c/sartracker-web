import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { applyMissionRuntime, useMissionStore } from '../../src/features/mission/mission-store'
import { startMissionRuntime } from '../../src/features/mission/start-mission-runtime'
import { startTrackingRuntime, type StartTrackingRuntimeDependencies } from '../../src/features/tracking/start-tracking-runtime'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'
import positions from '../fixtures/traccar-positions.json'
import { createSettingsDraft, DEFAULT_APP_SETTINGS, type AppSettings, type AppSettingsDraft } from '../../src/features/settings/settings-types'
import { loadAppSettings, saveAppSettings } from '../../src/infrastructure/settings-store/tauri-settings-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { userDataPath: string }): MissionStore & StartTrackingRuntimeDependencies['missionStore'] & {
    close(): void
  }
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  createElectronSettingsStore(options: { userDataPath: string }): {
    loadAppSettings(): Promise<AppSettings>
    saveAppSettings(input: AppSettingsDraft, options?: { getActiveMission(): Promise<unknown> }): Promise<AppSettings>
    loadRuntimeBootstrapSettings(force: boolean): Promise<{ trackingConfig: { baseUrl: string; password: string } }>
  }
}
const original = 'https://one.invalid/team'

/** Builds an offline settings draft with synthetic credentials. */
function draft(baseUrl = original, secretInput = 'first'): AppSettingsDraft {
  const defaults = createSettingsDraft(DEFAULT_APP_SETTINGS)
  return { ...defaults, dataSource: {
    ...defaults.dataSource, providerType: 'traccar_http', baseUrl, email: 'training', secretInput,
  } }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useMissionStore.setState(useMissionStore.getInitialState(), true)
  window.localStorage.clear()
})

it('keeps two servers’ device 3 and distinct fixes in separate SQLite missions through recovery [DON-415]', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'server-evidence-'))
  const settings = createElectronSettingsStore({ userDataPath })
  let db = createElectronMissionStore({ userDataPath })
  const options = { getActiveMission: () => db.getActiveMission() }
  const lifecycle = () => startMissionRuntime({ missionStore: db, applyRuntime: applyMissionRuntime })
  const other = 'https://two.invalid'
  const startTime = new Date(Date.now() - 3_600_000).toISOString()
  let stop: Awaited<ReturnType<typeof startTrackingRuntime>> | undefined
  /** Feed the actual poller hooks with the device belonging to the selected synthetic server. */
  async function connect(missionId: string) {
    const scope = createParticipationScope({
      participants: await db.listMissionParticipants!(missionId), membershipEvents: [],
    })
    let poll!: () => Promise<void>
    const dependencies: StartTrackingRuntimeDependencies = {
      config: (await settings.loadRuntimeBootstrapSettings(true)).trackingConfig,
      createClient: ({ baseUrl }) => baseUrl,
      createPoller: (url, hooks) => {
        expect([original, other]).toContain(url)
        const name = url === original ? 'Alpha' : 'Bravo'
        const timestamp = new Date(Date.now() - 60_000).toISOString()
        const fix = {
          ...normalizeTraccarPosition(positions[0]!, 'live'), id: name + '-fix', device_id: '3',
          timestamp, timestamp_source: 'fix' as const, lat: name === 'Alpha' ? 52 : 53, lon: -9,
        }
        poll = () => hooks.onSnapshot({
          devices: [{ device_id: '3', name, unique_id: name + '-radio', status: 'online',
            last_seen: timestamp, category: null }],
          positions: [fix], breadcrumbs: [fix], rawBreadcrumbsForPersistence: [fix],
        }, { historyResetKey: missionId })
        return { start: vi.fn(), stop: async () => undefined }
      },
      missionStore: db, applySnapshot: vi.fn(), applyStatus: vi.fn(), missionModelEnabled: true,
      cache: { read: async () => null, write: vi.fn() }, writeCache: false,
      readParticipationScope: () => scope, readParticipationScopeMissionId: () => missionId,
      readParticipationScopeStatus: () => 'ready',
    }
    const runtime = await startTrackingRuntime(dependencies)
    stop = runtime
    return {
      poll: () => poll(),
      change: () => runtime.reconfigure!({ ...dependencies, config: { baseUrl: other } }),
      disconnect: () => runtime.reconfigure!({ ...dependencies, config: null }),
    }
  }
  /** Assert both identity and full trail, so extra rows cannot hide behind an unchanged name. */
  async function verify(id: string, name: string, lat: number) {
    expect(await db.listDevices(id)).toMatchObject([{ device_id: '3', name, unique_id: name + '-radio' }])
    expect(await db.listPositions(id)).toMatchObject([{ device_id: '3', source_position_id: name + '-fix', lat }])
  }
  /** Model an empty, fully read history before the radio starts reporting. */
  async function enrol(missionId: string) {
    await db.addMissionParticipant!({
      mission_id: missionId, kind: 'device', ref: '3', confirmed_by: 'Training', effective_from: startTime,
    })
    for (const checkpoint of await db.listParticipantBackfillCheckpoints!(missionId)) {
      await db.upsertParticipantBackfillCheckpoint!({
        ...checkpoint, reconciled_until: checkpoint.window_to, completed: true,
      })
    }
  }
  try {
    const first = await (await lifecycle()).startMission({ name: 'First', startTime })
    await enrol(first.id)
    await settings.saveAppSettings(draft(), options)
    const a = await connect(first.id)
    await a.poll()
    await verify(first.id, 'Alpha', 52)
    await expect(a.change()).rejects.toThrow(/server/i)
    await a.disconnect()
    await expect(a.change()).rejects.toThrow(/server/i)
    await stop!()
    stop = undefined
    db.close()
    db = createElectronMissionStore({ userDataPath })
    const recovered = await lifecycle()
    expect(useMissionStore.getState().phase).toBe('recovery')
    expect((await db.getActiveMission())?.status).toBe('paused')
    await expect(settings.saveAppSettings(draft(other), options)).rejects.toThrow(/server/i)
    const resumed = await connect(first.id)
    await expect(resumed.change()).rejects.toThrow(/server/i)
    expect((await recovered.resumeRecoverableMission())?.status).toBe('active')
    await expect(resumed.change()).rejects.toThrow(/server/i)
    await verify(first.id, 'Alpha', 52)
    await recovered.finishMission()
    await stop!()
    stop = undefined
    await settings.saveAppSettings(draft(other), options)
    const second = await recovered.startMission({ name: 'Second', startTime })
    await enrol(second.id)
    await (await connect(second.id)).poll()
    await verify(second.id, 'Bravo', 53)
    await verify(first.id, 'Alpha', 52)
  } finally {
    await stop?.()
    db.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it('preserves the server and credentials on disk through disable, restart and recovery', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'server-lock-'))
  let missions = createElectronMissionStore({ userDataPath })
  const options = { getActiveMission: () => missions.getActiveMission() }
  try {
    const mission = await missions.createMission({ name: 'Training' })
    const store = createElectronSettingsStore({ userDataPath })
    await store.saveAppSettings(draft(), options)
    await expect(store.saveAppSettings(draft('https://two.invalid'), options)).rejects.toThrow(/server/i)
    await store.saveAppSettings(draft(' https://ONE.invalid:443/team/ ', 'rotated'), options)
    const disabled = createSettingsDraft(await store.loadAppSettings())
    await store.saveAppSettings({ ...disabled, dataSource: { ...disabled.dataSource, providerType: 'none' } }, options)
    await missions.pauseMission(mission.id)
    missions.close()
    missions = createElectronMissionStore({ userDataPath })
    const restart = createElectronSettingsStore({ userDataPath })
    for (const baseUrl of ['', 'https://one.invalid/other', 'https://two.invalid']) {
      await expect(restart.saveAppSettings({ ...disabled, dataSource: {
        ...disabled.dataSource, providerType: 'none', baseUrl, clearSecret: true,
      } }, options)).rejects.toThrow(/server/i)
    }
    await expect(restart.saveAppSettings(draft('https://two.invalid'), options)).rejects.toThrow(/server/i)
    expect((await restart.loadAppSettings()).dataSource.baseUrl).toContain('/team')
    await restart.saveAppSettings(draft(original, ''), options)
    expect((await restart.loadRuntimeBootstrapSettings(true)).trackingConfig.password).toBe('rotated')
    await expect(restart.saveAppSettings(draft('https://two.invalid'), {
      getActiveMission: async () => { throw new Error('private details') },
    })).rejects.toThrow(/could not check/i)
    await expect(restart.saveAppSettings(draft('https://two.invalid'))).rejects.toThrow(/could not check/i)
    await missions.finishMission(mission.id)
    await restart.saveAppSettings(draft('https://two.invalid'), options)
    expect((await restart.loadAppSettings()).dataSource.baseUrl).toBe('https://two.invalid')
  } finally {
    missions.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it.each(['', 'broken', 'file:///path', 'https://one.invalid/?token=test'])(
  'allows correction of an unusable address before locking the first valid one (%#)', async (baseUrl) => {
    await saveAppSettings(draft(baseUrl))
    useMissionStore.setState({ phase: 'active' })
    await saveAppSettings(draft())
    await expect(saveAppSettings(draft('https://two.invalid'))).rejects.toThrow(/server/i)
  },
)

it('serializes competing first saves by the legacy renderer [DON-415]', async () => {
  let saved = DEFAULT_APP_SETTINGS
  const invoke = vi.fn(async (command: string, args?: { input: AppSettingsDraft }) => {
    if (command === 'load_app_settings') return saved
    if (command !== 'save_app_settings' || !args) throw new Error('Unexpected call')
    saved = { ...saved, dataSource: args.input.dataSource }
    return saved
  })
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  useMissionStore.setState({ phase: 'active' })
  const first = saveAppSettings(draft())
  const stale = saveAppSettings(draft('https://two.invalid'))
  await first
  await expect(stale).rejects.toThrow(/server/i)
  expect(saved.dataSource.baseUrl).toBe(original)
  await saveAppSettings(draft(original, 'new'))
})

it('checks the saved browser address on every save, even for an old settings draft', async () => {
  const stale = draft('https://two.invalid')
  useMissionStore.setState({ phase: 'recovery' })
  await saveAppSettings(draft())
  await expect(saveAppSettings(stale)).rejects.toThrow(/server/i)
  expect((await loadAppSettings()).dataSource.baseUrl).toBe(original)
  useMissionStore.setState({ phase: 'idle' })
  await saveAppSettings(stale)
  expect((await loadAppSettings()).dataSource.baseUrl).toBe(stale.dataSource.baseUrl)
})
