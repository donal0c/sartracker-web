import { describe, expect, it, vi } from 'vitest'

import { syncDefaultParticipantGroup } from '../../src/features/participants/sync-default-participant-group'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../../src/features/settings/settings-types'

/** Settings with the given team default group. */
function settings(group: { groupId: string; name: string } | null): AppSettings {
  return { ...DEFAULT_APP_SETTINGS, missionDefaults: { ...DEFAULT_APP_SETTINGS.missionDefaults, defaultParticipantGroup: group } }
}

describe('team default group follows Settings [DON-296]', () => {
  it('applies the saved default at startup and after Settings is saved', async () => {
    const setDefaultGroup = vi.fn()
    const loadSettings = vi.fn()
      .mockResolvedValueOnce(settings({ groupId: '7', name: 'KMRT' }))
      .mockResolvedValueOnce(settings(null))
    const events = new EventTarget()

    const stop = syncDefaultParticipantGroup({ setDefaultGroup }, loadSettings, events)
    await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenLastCalledWith('7', 'KMRT', { chosenOnOtherConnection: true }))

    events.dispatchEvent(new Event('sartracker:settings-updated'))
    await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenLastCalledWith(null, null))

    stop()
    events.dispatchEvent(new Event('sartracker:settings-updated'))
    expect(loadSettings).toHaveBeenCalledTimes(2)
  })

  it('pre-ticks nothing when Settings cannot be read', async () => {
    const setDefaultGroup = vi.fn()
    syncDefaultParticipantGroup({ setDefaultGroup }, async () => { throw new Error('unreadable') }, new EventTarget())
    await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenCalledWith(null, null))
  })

  it('retains the browser team on the same blank connection but not on another server [DON-415]', async () => {
    const connection = { baseUrl: '', authMode: 'basic' as const, account: '' }
    const saved = {
      ...DEFAULT_APP_SETTINGS,
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        defaultParticipantGroup: { groupId: '7', name: 'Training', connection },
      },
    }
    const setDefaultGroup = vi.fn()
    const events = new EventTarget()
    const load = vi.fn().mockResolvedValueOnce(saved).mockResolvedValueOnce({
      ...saved, dataSource: { ...saved.dataSource, providerType: 'traccar_http', baseUrl: 'https://other.invalid' },
    })
    const stop = syncDefaultParticipantGroup({ setDefaultGroup }, load, events)
    await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenLastCalledWith('7', 'Training', { chosenOnOtherConnection: false }))
    events.dispatchEvent(new Event('sartracker:settings-updated'))
    await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenLastCalledWith('7', 'Training', { chosenOnOtherConnection: true }))
    stop()
  })

  it('binds the default to the connection it was chosen on [DON-402]', async () => {
    const connection = { baseUrl: 'https://a.example.test', authMode: 'basic' as const, account: 'coordinator' }
    /** Settings on the given server and user, with a default chosen on `connection`. */
    const on = (baseUrl: string, email: string, chosen: typeof connection | undefined) => ({
      ...DEFAULT_APP_SETTINGS,
      dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http' as const, baseUrl, authMode: 'basic' as const, email },
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        defaultParticipantGroup: { groupId: '7', name: 'Hill Team', ...(chosen === undefined ? {} : { connection: chosen }) },
      },
    }) as AppSettings
    for (const [settingsValue, otherConnection] of [
      [on('https://a.example.test/', 'Coordinator', connection), false],
      [on('https://A.example.test:443/', 'Coordinator', connection), false],
      [on('unset', 'coordinator', { ...connection, baseUrl: 'unset' }), false],
      [on('other', 'coordinator', { ...connection, baseUrl: 'unset' }), true],
      [on('https://b.example.test', 'coordinator', connection), true],
      [on('https://a.example.test', 'someone-else', connection), true],
      [on('https://a.example.test', 'coordinator', undefined), true],
    ] as const) {
      const setDefaultGroup = vi.fn()
      syncDefaultParticipantGroup({ setDefaultGroup }, async () => settingsValue, new EventTarget())
      await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenCalledWith('7', 'Hill Team', { chosenOnOtherConnection: otherConnection }))
    }
  })

  it('never auto-ticks the default for a token login, with or without a default saved [DON-402]', async () => {
    /** Token-login settings, with or without a saved default. */
    const bearer = (withDefault: boolean) => ({
      ...DEFAULT_APP_SETTINGS,
      dataSource: {
        ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http' as const, baseUrl: 'https://a.example.test',
        authMode: 'bearer' as const, email: '',
      },
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        defaultParticipantGroup: withDefault ? { groupId: '7', name: 'Hill Team' } : null,
      },
    }) as AppSettings
    for (const [settingsValue, groupId, name] of [[bearer(true), '7', 'Hill Team'], [bearer(false), null, null]] as const) {
      const setDefaultGroup = vi.fn()
      syncDefaultParticipantGroup({ setDefaultGroup }, async () => settingsValue, new EventTarget())
      await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenCalledWith(groupId, name, { tokenLogin: true }))
    }
  })
})
