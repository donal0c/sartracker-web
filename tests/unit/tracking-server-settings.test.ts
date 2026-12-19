import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createSettingsDraft, DEFAULT_APP_SETTINGS, type AppSettings, type AppSettingsDraft } from '../../src/features/settings/settings-types'
import { loadAppSettings, saveAppSettings } from '../../src/infrastructure/settings-store/tauri-settings-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { userDataPath: string }): {
    createMission(input: { name: string }): Promise<{ id: string }>
    getActiveMission(): Promise<unknown>
    pauseMission(id: string): Promise<unknown>
    finishMission(id: string): Promise<unknown>
    close(): void
  }
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  createElectronSettingsStore(options: { userDataPath: string }): {
    loadAppSettings(): Promise<AppSettings>
    saveAppSettings(input: AppSettingsDraft, options?: { getActiveMission(): Promise<unknown> }): Promise<AppSettings>
    loadRuntimeBootstrapSettings(force: boolean): Promise<{ trackingConfig: { password: string } }>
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
  useMissionStore.setState(useMissionStore.getInitialState(), true)
  window.localStorage.clear()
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
