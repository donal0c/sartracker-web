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
      [on('https://b.example.test', 'coordinator', connection), true],
      [on('https://a.example.test', 'someone-else', connection), true],
      [on('https://a.example.test', 'coordinator', undefined), true],
    ] as const) {
      const setDefaultGroup = vi.fn()
      syncDefaultParticipantGroup({ setDefaultGroup }, async () => settingsValue, new EventTarget())
      await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenCalledWith('7', 'Hill Team', { chosenOnOtherConnection: otherConnection }))
    }
  })

  it('binds a bearer default to the token fingerprint, and never treats an unidentified bearer account as the same [DON-402]', async () => {
    /** Bearer settings whose saved token has the given fingerprint, with a default chosen under `chosen`. */
    const bearer = (fingerprint: string | undefined, chosen: string) => ({
      ...DEFAULT_APP_SETTINGS,
      dataSource: {
        ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http' as const, baseUrl: 'https://a.example.test',
        authMode: 'bearer' as const, email: '', ...(fingerprint === undefined ? {} : { accountFingerprint: fingerprint }),
      },
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        defaultParticipantGroup: { groupId: '7', name: 'Hill Team', connection: { baseUrl: 'https://a.example.test', authMode: 'bearer' as const, account: chosen } },
      },
    }) as AppSettings
    const A = 'hmac-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const B = 'hmac-sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    for (const [settingsValue, otherConnection] of [
      [bearer(A, A), false],
      [bearer(B, A), true],
      [bearer(undefined, ''), true],
    ] as const) {
      const setDefaultGroup = vi.fn()
      syncDefaultParticipantGroup({ setDefaultGroup }, async () => settingsValue, new EventTarget())
      await vi.waitFor(() => expect(setDefaultGroup).toHaveBeenCalledWith('7', 'Hill Team', { chosenOnOtherConnection: otherConnection }))
    }
  })
})

