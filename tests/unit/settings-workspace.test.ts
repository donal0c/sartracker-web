import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { useSettingsApplyStore } from '../../src/features/settings/settings-apply-store'
import type { AppSettingsDraft } from '../../src/features/settings/settings-types'

const mocks = vi.hoisted(() => ({
  loadAppSettings: vi.fn(),
  saveAppSettings: vi.fn(),
  testTrackingConnection: vi.fn(),
  getAppRuntimeController: vi.fn(),
  readCoordinateDisplayMode: vi.fn(),
  persistCoordinateDisplayMode: vi.fn(),
  isTauriRuntimeAvailable: vi.fn(),
  isElectronRuntimeAvailable: vi.fn(),
}))

vi.mock('../../src/infrastructure/settings-store/tauri-settings-store', () => ({
  loadAppSettings: mocks.loadAppSettings,
  saveAppSettings: mocks.saveAppSettings,
  testTrackingConnection: mocks.testTrackingConnection,
}))

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({
  getAppRuntimeController: mocks.getAppRuntimeController,
}))

vi.mock('../../src/lib/coordinate-preferences', () => ({
  readCoordinateDisplayMode: mocks.readCoordinateDisplayMode,
  persistCoordinateDisplayMode: mocks.persistCoordinateDisplayMode,
}))

vi.mock('../../src/lib/tauri-runtime', () => ({
  isTauriRuntimeAvailable: mocks.isTauriRuntimeAvailable,
}))

vi.mock('../../src/lib/desktop-runtime', () => ({
  isElectronRuntimeAvailable: mocks.isElectronRuntimeAvailable,
}))

describe('SettingsWorkspace', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    useSettingsApplyStore.setState(useSettingsApplyStore.getInitialState())
  })

  it('says when saved settings were damaged and set aside, until Save repairs them [M-47] [DON-360]', async () => {
    const notice = 'Saved settings could not be read, so SAR Tracker set them aside and started with default settings.'
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults()
    // A stateful store: Save replaces what the next open loads, as the main
    // process does once it has rewritten settings.json.
    let stored: typeof DEFAULT_APP_SETTINGS & { settingsRecoveryNotice?: string } =
      { ...DEFAULT_APP_SETTINGS, settingsRecoveryNotice: notice }
    mocks.loadAppSettings.mockImplementation(async () => stored)
    mocks.saveAppSettings.mockImplementation(async (draft: AppSettingsDraft) => {
      stored = { ...DEFAULT_APP_SETTINGS, missionDefaults: draft.missionDefaults }
      return stored
    })
    const onClose = vi.fn()
    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await waitForEnabledButton('[data-testid="settings-save"]')

    const banner = document.querySelector('[data-testid="settings-recovery-notice"]')
    expect(banner?.textContent).toBe(notice)
    expect(banner?.getAttribute('role')).toBe('alert')
    // Save stays available: it is how the damaged file is repaired.
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(false)

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })
    expect(mocks.saveAppSettings).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()

    act(() => root?.unmount())
    host?.remove()
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')
    expect(mocks.loadAppSettings).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="settings-recovery-notice"]')).toBeNull()
  })

  it('warns on the first Settings screen about a saved folder that was never written to, and keeps the warning when Save fails [audit B10]', async () => {
    const notice = 'SAR Tracker never wrote mission data or a backup to the folder saved in Settings. Backup mission root: /synthetic/usb.'
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults({ ...DEFAULT_APP_SETTINGS, unusedMissionRootsNotice: notice })
    mocks.saveAppSettings.mockRejectedValueOnce(new Error('Settings store unavailable.'))
    mocks.saveAppSettings.mockResolvedValueOnce(DEFAULT_APP_SETTINGS)
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')

    const banner = () => document.querySelector('[data-testid="settings-unused-mission-roots-notice"]')
    expect(getButton('[data-testid="settings-section-tracking-sources"]').getAttribute('aria-current')).toBe('page')
    expect(banner()?.textContent).toBe(notice)
    expect(banner()?.getAttribute('role')).toBe('alert')
    expect(document.querySelector('[data-testid="settings-recovery-notice"]')).toBeNull()

    await act(async () => getButton('[data-testid="settings-save"]').click())
    expect(banner()?.textContent).toBe(notice)

    await act(async () => getButton('[data-testid="settings-save"]').click())
    expect(banner()).toBeNull()
  })

  it('refreshes groups and devices through the Start step path when it opens with no mission running [DON-402]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const { useParticipantStore } = await import('../../src/features/participants/participant-store')
    const { useMissionStore } = await import('../../src/features/mission/mission-store')
    arrangeDefaults()
    const refreshCatalogue = vi.fn().mockResolvedValue(undefined)
    useParticipantStore.setState({ controller: { refreshCatalogue } as never })
    useMissionStore.setState({ phase: 'idle' })
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')
    expect(refreshCatalogue).toHaveBeenCalledWith({ startStep: true })
    useParticipantStore.setState({ controller: null })
  })

  it('keeps the damaged-settings notice when Save fails [DON-360]', async () => {
    const notice = 'Saved settings could not be read, so SAR Tracker set them aside and started with default settings.'
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults({ ...DEFAULT_APP_SETTINGS, settingsRecoveryNotice: notice })
    mocks.saveAppSettings.mockRejectedValue(new Error('Settings store unavailable.'))
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(document.querySelector('[data-testid="settings-recovery-notice"]')?.textContent).toBe(notice)
  })

  describe('menu of five sections [DON-343]', () => {
    it('shows a menu of the five sections and opens on Tracking sources with the default group', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await waitForEnabledButton('[data-testid="settings-save"]')

      const items = [...document.querySelectorAll('[data-testid="settings-section-nav"] button')]
      expect(items.map((item) => item.textContent)).toEqual([
        expect.stringContaining('Mission defaults'),
        expect.stringContaining('Tracking sources'),
        expect.stringContaining('Mapping'),
        expect.stringContaining('Weather links'),
        expect.stringContaining('Advanced'),
      ])
      expect(getButton('[data-testid="settings-section-tracking-sources"]').getAttribute('aria-current')).toBe('page')
      expect(document.querySelector('[data-testid="settings-default-participant-group"]')).not.toBeNull()
      expect(document.querySelector('[data-testid="settings-provider-url"]')).not.toBeNull()
      // Other sections are not on the same long page any more.
      expect(document.querySelector('[data-testid="weather-link-add"]')).toBeNull()
      expect(document.querySelector('[data-testid="settings-auto-save-interval"]')).toBeNull()
    })

    it('puts every current setting in one of the five sections', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await waitForEnabledButton('[data-testid="settings-save"]')

      const expected: Record<string, readonly string[]> = {
        'mission-defaults': ['settings-coordinator-roster', 'settings-admin-roster', 'settings-stationary-heartbeat', 'settings-stationary-movement-floor'],
        'tracking-sources': ['settings-default-participant-group', 'settings-provider-url', 'settings-provider-email', 'settings-provider-secret', 'settings-auto-connect', 'settings-auto-refresh-enabled', 'settings-auto-refresh-interval'],
        mapping: ['official-map-source-status', 'official-map-source-path', 'official-map-package-status', 'settings-coordinate-display-mode'],
        'weather-links': ['weather-link-add'],
        advanced: ['settings-auto-save-enabled', 'settings-auto-save-interval', 'settings-storage-location', 'settings-tracking-cache-enabled', 'settings-replay-enabled', 'settings-repair-layer-structure'],
      }
      for (const [section, testIds] of Object.entries(expected)) {
        await openSection(section)
        for (const testId of testIds) {
          expect(document.querySelector(`[data-testid="${testId}"]`), `${testId} in ${section}`).not.toBeNull()
        }
      }
    })

    it('offers no storage folder to choose and says where mission data and its backup really are [audit B10]', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      mocks.isElectronRuntimeAvailable.mockReturnValue(true)
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await openSection('advanced')

      expect(document.querySelector('[data-testid="settings-primary-root"]')).toBeNull()
      expect(document.querySelector('[data-testid="settings-backup-root"]')).toBeNull()
      expect(document.querySelector('[data-testid="settings-section-advanced"]')).not.toBeNull()
      const location = document.querySelector('[data-testid="settings-storage-location"]')?.textContent ?? ''
      expect(location).toContain('SAR Tracker data folder on this computer')
      expect(location).toContain('in the same folder')
      expect(location).toContain('With Auto-save off, that copy is not kept up to date')
      expect(location).toContain('does not protect against losing this computer or its disk')
      expect(location).toContain('More → Diagnostics')
    })

    it('promises no backup in browser testing mode, where there is none [audit B10]', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      mocks.isElectronRuntimeAvailable.mockReturnValue(false)
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await openSection('advanced')

      const location = document.querySelector('[data-testid="settings-storage-location"]')?.textContent ?? ''
      expect(location).toContain('mission data is kept only in this browser session')
      expect(location).toContain('There is no backup copy')
      expect(location).not.toContain('data folder')
    })

    it('keeps edits when moving between sections and still warns before discarding them', async () => {
      const onClose = vi.fn()
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await openSection('advanced')
      setInputValue(await waitForInput('[data-testid="settings-auto-save-interval"]'), '77')

      await openSection('weather-links')
      await openSection('advanced')
      expect((await waitForInput('[data-testid="settings-auto-save-interval"]')).value).toBe('77')

      await act(async () => {
        getButton('[data-testid="workspace-close-btn"]').click()
      })
      expect(document.querySelector('[data-testid="settings-discard-confirmation"]')).not.toBeNull()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('marks a section whose errors block saving', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await openSection('weather-links')
      await act(async () => {
        getButton('[data-testid="weather-link-add"]').click()
      })
      setInputValue(await waitForInput('[data-testid="weather-link-url-0"]'), 'javascript:alert(1)')
      await openSection('tracking-sources')

      expect(getButton('[data-testid="settings-save"]').disabled).toBe(true)
      expect(document.querySelector('[data-testid="settings-section-weather-links-errors"]')?.textContent).toBe('2')
      expect(document.querySelector('[data-testid="settings-blocking-errors"]')?.textContent).toContain('Weather links')
    })

    it('opens on Mission defaults at admin sign-off when asked', async () => {
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      const { setBrowserAdminAccess } = await import('../../src/features/admin-sign-off/admin-approval')
      setBrowserAdminAccess(async () => ({ code: 'done', state: 'unconfigured', ready: false, copyWarning: false, admins: [] }))
      try {
        arrangeDefaults()
        render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn(), focusTarget: 'admin-sign-off' }))
        await waitForTextArea('[data-testid="settings-admin-roster"]')
        expect(getButton('[data-testid="settings-section-mission-defaults"]').getAttribute('aria-current')).toBe('page')
        await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('dmin sign-off'))
      } finally {
        setBrowserAdminAccess(null)
      }
    })
  })

  describe('saving while tracking is live [DON-352, audit M-67]', () => {
    it('asks before a save that would stop live tracking, and saves only after confirmation', async () => {
      const onClose = vi.fn()
      const reloadSettings = vi.fn().mockResolvedValue(undefined)
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults({
        ...DEFAULT_APP_SETTINGS,
        dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://traccar.example.org', secretPresent: true, email: 'ops@example.org' },
      })
      mocks.getAppRuntimeController.mockReturnValue({ reloadSettings, isTrackingConnected: () => true, dispose: vi.fn() })
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await waitForEnabledButton('[data-testid="settings-save"]')

      await act(async () => {
        getButton('[data-testid="settings-provider-none"]').click()
      })
      await act(async () => {
        getButton('[data-testid="settings-save"]').click()
      })

      const confirmation = document.querySelector('[data-testid="settings-stop-tracking-confirmation"]')
      expect(confirmation?.textContent).toContain('stop live tracking')
      expect(confirmation?.textContent).toContain('The tracking provider is set to None.')
      expect(mocks.saveAppSettings).not.toHaveBeenCalled()

      await act(async () => {
        getButton('[data-testid="settings-stop-tracking-confirm"]').click()
      })
      await flushMicrotasks()

      expect(mocks.saveAppSettings).toHaveBeenCalledOnce()
      expect(onClose).toHaveBeenCalledOnce()
      expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: false })
    })

    it('saves without asking when tracking carries on', async () => {
      const onClose = vi.fn()
      const reloadSettings = vi.fn().mockResolvedValue(undefined)
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults({
        ...DEFAULT_APP_SETTINGS,
        dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://traccar.example.org', secretPresent: true, email: 'ops@example.org', autoConnect: false },
      })
      mocks.getAppRuntimeController.mockReturnValue({ reloadSettings, isTrackingConnected: () => true, dispose: vi.fn() })
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await waitForEnabledButton('[data-testid="settings-save"]')

      await act(async () => {
        getButton('[data-testid="settings-save"]').click()
      })
      await flushMicrotasks()

      expect(document.querySelector('[data-testid="settings-stop-tracking-confirmation"]')).toBeNull()
      expect(onClose).toHaveBeenCalledOnce()
      expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: false })
    })

    it('will not confirm a stop-tracking save once the draft has become invalid', async () => {
      const onClose = vi.fn()
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults({
        ...DEFAULT_APP_SETTINGS,
        dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://traccar.example.org', secretPresent: true, email: 'ops@example.org' },
      })
      mocks.getAppRuntimeController.mockReturnValue({ reloadSettings: vi.fn(), isTrackingConnected: () => true, dispose: vi.fn() })
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await waitForEnabledButton('[data-testid="settings-save"]')
      await act(async () => {
        ;(await waitForInput('[data-testid="settings-auto-refresh-enabled"]')).click()
      })
      await act(async () => {
        getButton('[data-testid="settings-save"]').click()
      })
      expect(document.querySelector('[data-testid="settings-stop-tracking-confirmation"]')).not.toBeNull()

      setInputValue(await waitForInput('[data-testid="settings-provider-url"]'), 'not-a-url')
      const confirm = getButton('[data-testid="settings-stop-tracking-confirm"]')
      expect(confirm.disabled).toBe(true)
      await act(async () => {
        confirm.click()
      })
      await flushMicrotasks()

      expect(mocks.saveAppSettings).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('keeps the settings open when the operator chooses to keep editing', async () => {
      const onClose = vi.fn()
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults({
        ...DEFAULT_APP_SETTINGS,
        dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://traccar.example.org', secretPresent: true, email: 'ops@example.org' },
      })
      mocks.getAppRuntimeController.mockReturnValue({ reloadSettings: vi.fn(), isTrackingConnected: () => true, dispose: vi.fn() })
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await waitForEnabledButton('[data-testid="settings-save"]')
      await act(async () => {
        getButton('[data-testid="settings-provider-none"]').click()
      })
      await act(async () => {
        getButton('[data-testid="settings-save"]').click()
      })
      await act(async () => {
        getButton('[data-testid="settings-stop-tracking-cancel"]').click()
      })

      expect(document.querySelector('[data-testid="settings-stop-tracking-confirmation"]')).toBeNull()
      expect(mocks.saveAppSettings).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('shows the operator a failure to apply saved settings, not only the console', async () => {
      const onClose = vi.fn()
      const reloadSettings = vi.fn().mockRejectedValue(new Error('IPC down'))
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
      arrangeDefaults()
      mocks.getAppRuntimeController.mockReturnValue({ reloadSettings, isTrackingConnected: () => false, dispose: vi.fn() })
      render(React.createElement(SettingsWorkspace, { open: true, onClose }))
      await waitForEnabledButton('[data-testid="settings-save"]')

      await act(async () => {
        getButton('[data-testid="settings-save"]').click()
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await flushMicrotasks()

      const notice = document.querySelector('[data-testid="settings-apply-failure"]')
      expect(notice?.getAttribute('role')).toBe('alert')
      expect(notice?.textContent).toContain('IPC down')
      expect(notice?.textContent).toContain('Settings were saved')
      expect(notice?.textContent).toContain('Settings → Save & Close')
      expect(notice?.textContent).not.toContain('Reconnect')
      consoleError.mockRestore()
    })
  })

  it('does not offer groups from the old server after a failed switch [DON-415]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const { useParticipantStore } = await import('../../src/features/participants/participant-store')
    arrangeDefaults({
      ...DEFAULT_APP_SETTINGS, dataSource: { ...DEFAULT_APP_SETTINGS.dataSource, baseUrl: 'https://two.invalid' },
    })
    useSettingsApplyStore.getState().recordAppliedServer('https://one.invalid')
    useSettingsApplyStore.getState().recordSavedServer('https://two.invalid')
    useParticipantStore.setState({ availableGroups: [{ group_id: '3', name: 'Old team', parent_group_id: null }] })
    try {
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      const groups = await waitForElement('[data-testid="settings-default-participant-group"]')
      expect(groups.textContent).not.toContain('Old team')
      expect(document.querySelector('[data-testid="settings-default-group-refresh-error"]')?.textContent)
        .toContain('Settings → Save & Close')
    } finally { act(() => useParticipantStore.setState({ availableGroups: [] })) }
  })

  it('keeps the first saved address locked when reopening Settings fails [DON-415]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const { useMissionStore } = await import('../../src/features/mission/mission-store')
    arrangeDefaults()
    useMissionStore.setState({ phase: 'active' })
    const saved = { ...DEFAULT_APP_SETTINGS, dataSource: {
      ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://one.invalid',
      email: 'training', secretPresent: true,
    } }
    mocks.saveAppSettings.mockResolvedValue(saved)
    const props = { open: true, onClose: vi.fn() }
    try {
      render(React.createElement(SettingsWorkspace, props))
      const input = await waitForInput('[data-testid="settings-provider-url"]')
      expect(input.readOnly).toBe(false)
      await act(async () => { getButton('[data-testid="settings-provider-traccar"]').click() })
      setInputValue(input, saved.dataSource.baseUrl)
      setInputValue(await waitForInput('[data-testid="settings-provider-email"]'), 'training')
      setInputValue(await waitForInput('[data-testid="settings-provider-secret"]'), 'test')
      await act(async () => { getButton('[data-testid="settings-save"]').click() })
      expect(props.onClose).toHaveBeenCalledOnce()
      await act(async () => { root?.render(React.createElement(SettingsWorkspace, { ...props, open: false })) })
      mocks.loadAppSettings.mockRejectedValueOnce(new Error('Read failed'))
      await act(async () => { root?.render(React.createElement(SettingsWorkspace, props)) })
      const reopened = await waitForInput('[data-testid="settings-provider-url"]')
      expect(reopened.value).toBe(saved.dataSource.baseUrl)
      expect(reopened.readOnly).toBe(true)
    } finally { act(() => useMissionStore.setState({ phase: 'idle' })) }
  })

  it('asks for the login again when the saved server address is changed [DON-219]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults({ ...DEFAULT_APP_SETTINGS, dataSource: { ...DEFAULT_APP_SETTINGS.dataSource,
      providerType: 'traccar_http', baseUrl: 'https://team.invalid', email: 'training', secretPresent: true } })
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')
    const type = (testId: string, value: string) => act(() => {
      const field = document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    type('settings-provider-url', 'https://other.invalid')
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(true)
    expect(getButton('[data-testid="settings-test-connection"]').disabled).toBe(true)
    expect(document.body.textContent).toContain('The saved login is only sent to the server it was saved for.')
    type('settings-provider-secret', 'synthetic-new')
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(false)
  })

  it('closes after a successful save', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockImplementation(async (draft: AppSettingsDraft) => ({
      ...DEFAULT_APP_SETTINGS,
      missionDefaults: draft.missionDefaults,
    }))
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await waitForEnabledButton('[data-testid="settings-save"]')

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(mocks.saveAppSettings).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows operator-configurable stationary-attention hypotheses [DON-269]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save"]')
    await openSection('mission-defaults')
    expect(document.querySelector('[data-testid="settings-stationary-heartbeat"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="settings-stationary-movement-floor"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="settings-stationary-attention-note"]')?.textContent).toContain('attention')
  })

  it('closes after persisting settings without waiting for a slow reconnect', async () => {
    const onClose = vi.fn()
    const reloadSettings = vi.fn(() => new Promise<void>(() => undefined))
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue({ reloadSettings, isTrackingConnected: () => false, dispose: vi.fn() })
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await waitForEnabledButton('[data-testid="settings-save-connect"]')

    await act(async () => {
      getButton('[data-testid="settings-save-connect"]').click()
    })
    await flushMicrotasks()

    expect(mocks.saveAppSettings).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: true })
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(
      reloadSettings.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    )
  })

  it('says saved settings were not applied when this window has stopped tracking [audit B1]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const { useSettingsApplyStore } = await import('../../src/features/settings/settings-apply-store')
    const { markTrackingStopped, useTrackingStore } = await import('../../src/features/tracking/tracking-store')
    arrangeDefaults()
    markTrackingStopped()
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await waitForEnabledButton('[data-testid="settings-save-connect"]')
    await act(async () => {
      getButton('[data-testid="settings-save-connect"]').click()
    })
    await flushMicrotasks()

    expect(mocks.saveAppSettings).toHaveBeenCalledOnce()
    expect(JSON.stringify(useSettingsApplyStore.getState().failure)).toMatch(/saved but not applied\. Tracking has stopped and cannot reconnect/u)
    useSettingsApplyStore.setState(useSettingsApplyStore.getInitialState(), true)
    useTrackingStore.setState(useTrackingStore.getInitialState(), true)
  })

  it('keeps the workspace open when save fails', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockRejectedValue(new Error('Settings store unavailable.'))
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await waitForEnabledButton('[data-testid="settings-save"]')

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(onClose).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Settings store unavailable.')
  })

  it('does not strip roster spaces while an operator is typing a name', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mission-defaults')
    const rosterInput = await waitForTextArea('[data-testid="settings-coordinator-roster"]')

    setTextAreaValue(rosterInput, 'Cathal ')

    expect(rosterInput.value).toBe('Cathal ')
  })

  it('keeps focus while an operator types weather link names and URLs', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('weather-links')
    await waitForEnabledButton('[data-testid="weather-link-add"]')

    await act(async () => {
      getButton('[data-testid="weather-link-add"]').click()
    })

    const nameInput = await waitForInput('[data-testid="weather-link-name-0"]')
    nameInput.focus()
    setInputValue(nameInput, 'M')

    expect(document.activeElement).toBe(nameInput)

    setInputValue(nameInput, 'Met Éireann')
    expect(nameInput.value).toBe('Met Éireann')

    const urlInput = await waitForInput('[data-testid="weather-link-url-0"]')
    urlInput.focus()
    setInputValue(urlInput, 'met.ie')

    expect(document.activeElement).toBe(urlInput)
    expect(urlInput.value).toBe('met.ie')
  })

  it('shows official map source status and lets an admin enter a MapGenie source path', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue({
      ...DEFAULT_APP_SETTINGS,
      officialMaps: {
        ...DEFAULT_APP_SETTINGS.officialMaps,
        sourceType: 'mapgenie_file',
        sourcePath: '/private/maps/mountainrescue_org.txt',
        status: 'configured',
        username: 'mountainrescue_org',
        availableSources: ['official_discovery_topo'],
        serviceCount: 1,
        message: 'Official Discovery Topo source configured.',
      },
    })
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mapping')

    const sourcePathInput = await waitForInput('[data-testid="official-map-source-path"]')
    expect(document.body.textContent).toContain('Official maps')
    expect(document.body.textContent).toContain('Official Discovery Topo source configured.')
    expect(document.body.textContent).toContain('mountainrescue_org')
    expect(sourcePathInput.value).toBe('/private/maps/mountainrescue_org.txt')

    setInputValue(sourcePathInput, '/Volumes/Untitled/mountainrescue_org.txt')

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(mocks.saveAppSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        officialMaps: expect.objectContaining({
          sourceType: 'mapgenie_file',
          sourcePath: '/Volumes/Untitled/mountainrescue_org.txt',
        }),
      }),
    )
  })

  it('shows sanitized official map package readiness in settings', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue({
      ...DEFAULT_APP_SETTINGS,
      officialMaps: {
        ...DEFAULT_APP_SETTINGS.officialMaps,
        packages: [
          {
            id: 'official_discovery_topo-ready',
            sourceType: 'mbtiles',
            mapId: 'official_discovery_topo',
            packagePath: '/private/maps/reeks-standard-60km-z16.mbtiles',
            status: 'ready',
            bounds: [-10.25, 51.85, -9.45, 52.35],
            minZoom: 8,
            maxZoom: 16,
            tileCount: 31_729,
            tileFormat: 'png',
            createdAt: '2026-06-05T10:00:00.000Z',
            verifiedAt: '2026-06-05T10:11:12.000Z',
            message: 'Official Discovery Topo package is ready.',
          },
          {
            id: 'official_discovery_topo-missing',
            sourceType: 'mbtiles',
            mapId: 'official_discovery_topo',
            packagePath: '/private/maps/missing.mbtiles',
            status: 'missing',
            bounds: null,
            minZoom: null,
            maxZoom: null,
            tileCount: 0,
            tileFormat: '',
            createdAt: '',
            verifiedAt: '2026-06-05T10:12:12.000Z',
            message: 'Official map package file was not found.',
          },
        ],
      },
    })
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mapping')

    const packageStatus = await waitForElement('[data-testid="official-map-package-status"]')
    expect(packageStatus.textContent).toContain('Official offline packages')
    expect(packageStatus.textContent).toContain('Discovery Topo')
    expect(packageStatus.textContent).toContain('Ready')
    expect(packageStatus.textContent).toContain('Missing')
    expect(packageStatus.textContent).toContain('31,729')
    expect(packageStatus.textContent).toContain('z8 – z16')
    expect(packageStatus.textContent).not.toContain('/private/maps')
    expect(packageStatus.textContent).not.toContain('reeks-standard-60km-z16.mbtiles')
  })

  it.each(['active', 'paused', 'recovery'] as const)('explains why map setup is blocked during %s [DON-448]', async (phase) => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const { useMissionStore } = await import('../../src/features/mission/mission-store')
    arrangeDefaults()
    mocks.isElectronRuntimeAvailable.mockReturnValue(true)
    const choose = vi.fn()
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: { chooseOfficialMapPackagePath: choose } })
    useMissionStore.setState({ phase })
    try {
      render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
      await openSection('mapping')
      const add = getButton('[data-testid="choose-official-map-package"]')
      expect(add.disabled).toBe(true)
      expect(document.getElementById('map-setup-notice')?.textContent).toContain(
        phase === 'active' ? 'running' : phase === 'paused' ? 'paused' : 'recovery')
      add.click()
      expect(choose).not.toHaveBeenCalled()
      act(() => useMissionStore.setState({ phase: 'idle' }))
      expect(add.disabled).toBe(false)
      expect(document.getElementById('map-setup-notice')).toBeNull()
    } finally { act(() => useMissionStore.setState({ phase: 'idle' })) }
  })

  it('lets the operator close Settings when the drive hangs and ignores late replies [DON-144]', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults()
    const onClose = vi.fn()
    let finish!: () => void
    const hung = new Promise<void>((resolve) => { finish = resolve })
    let choose!: () => void
    const chooser = new Promise<void>((resolve) => { choose = resolve })
    const unsubscribe = vi.fn()
    const bridge = {
      chooseOfficialMapPackagePath: vi.fn(async () => {
        await chooser
        return '/synthetic/source.mbtiles'
      }),
      onOfficialMapPackageProgress: () => unsubscribe,
      importOfficialMapPackage: async () => {
        await hung
        return { packagePath: '/synthetic/late.mbtiles', message: 'File checked.', sizeBytes: 12345 }
      },
      cancelOfficialMapPackageImport: vi.fn().mockResolvedValue(undefined),
      discardOfficialMapPackageImport: vi.fn().mockResolvedValue(undefined),
    }
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: bridge })
    mocks.isElectronRuntimeAvailable.mockReturnValue(true)
    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mapping')
    await act(async () => getButton('[data-testid="choose-official-map-package"]').click())
    const add = getButton('[data-testid="choose-official-map-package"]')
    expect(document.body.textContent).toContain('Choose a Discovery map file')
    expect(document.body.textContent).not.toContain('Copying Discovery')
    expect(add.disabled).toBe(true)
    await act(async () => {
      add.click()
      choose()
    })
    expect(bridge.chooseOfficialMapPackagePath).toHaveBeenCalledOnce()
    await act(async () => getButton('[data-testid="cancel-official-map-package"]').click())
    expect(bridge.cancelOfficialMapPackageImport).toHaveBeenCalledOnce()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(false)
    await act(async () => getButton('[data-testid="workspace-close-btn"]').click())
    expect(onClose).toHaveBeenCalledOnce()
    await act(async () => finish())
    expect(bridge.discardOfficialMapPackageImport).toHaveBeenCalledWith('/synthetic/late.mbtiles')
    expect(document.body.textContent).not.toContain('Save & Close to use this map')
    expect(getButton('[data-testid="choose-official-map-package"]').disabled).toBe(false)
  })

  it('keeps new tracking credentials separate from pending map saves', async () => {
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    arrangeDefaults({
      ...DEFAULT_APP_SETTINGS,
      dataSource: {
        ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', secretPresent: true,
        baseUrl: 'https://tracking.example.test', email: 'operator@example.test',
      },
    })
    mocks.isElectronRuntimeAvailable.mockReturnValue(true)
    const bridge = {
      chooseOfficialMapPackagePath: async () => '/synthetic/source.mbtiles',
      importOfficialMapPackage: async () => ({
        packagePath: '/synthetic/copy.mbtiles', message: 'File checked.', sizeBytes: 12345,
      }),
    }
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: bridge })
    render(React.createElement(SettingsWorkspace, { open: true, onClose: vi.fn() }))
    await openSection('mapping')
    await act(async () => getButton('[data-testid="choose-official-map-package"]').click())
    expect(document.body.textContent).toContain('Review coverage in Mapping before saving.')
    await openSection('tracking-sources')
    const secret = await waitForInput('[data-testid="settings-provider-secret"]')
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(false)
    setInputValue(secret, 'synthetic-new')
    expect(document.body.textContent).toContain('Save tracking login changes separately')
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(true)
    setInputValue(secret, '')
    expect(getButton('[data-testid="settings-save"]').disabled).toBe(false)
  })

  it('lets an Electron admin choose a MapGenie source file and Discovery MBTiles package', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    const bridge = {
      chooseOfficialMapSourceFilePath: vi.fn().mockResolvedValue('/Volumes/team/mountainrescue_org.txt'),
      chooseOfficialMapPackagePath: vi.fn().mockResolvedValue('/Volumes/team/reeks-standard-60km-z16.mbtiles'),
      importOfficialMapPackage: vi.fn().mockResolvedValue({
        packagePath: '/Users/test/Library/Application Support/SAR Tracker/official-map-packages/official_discovery_topo.mbtiles',
        sizeBytes: 5 * 1024 ** 3,
        replacedExisting: false,
        message: 'Official map package copied into SAR Tracker storage.',
      }),
    }
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true,
      value: bridge,
    })
    mocks.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)
    mocks.isElectronRuntimeAvailable.mockReturnValue(true)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mapping')

    await waitForElement('[data-testid="choose-official-map-source-file"]')
    await act(async () => {
      getButton('[data-testid="choose-official-map-source-file"]').click()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(bridge.chooseOfficialMapSourceFilePath).toHaveBeenCalledOnce()
    expect((await waitForInput('[data-testid="official-map-source-path"]')).value).toBe(
      '/Volumes/team/mountainrescue_org.txt',
    )

    await act(async () => {
      getButton('[data-testid="choose-official-map-package"]').click()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(bridge.chooseOfficialMapPackagePath).toHaveBeenCalledOnce()
    expect(bridge.importOfficialMapPackage).toHaveBeenCalledWith({
      sourcePath: '/Volumes/team/reeks-standard-60km-z16.mbtiles',
      mapId: 'official_discovery_topo',
    })
    expect(document.body.textContent).toContain('Save & Close to use this map')
    expect(document.body.textContent).toContain('5.00 GB')
    expect(document.body.textContent).not.toMatch(/National|Mission Area|Kerry\/West/u)
    expect(document.body.textContent).toContain('copied into SAR Tracker storage')
    const { useMissionStore } = await import('../../src/features/mission/mission-store')
    try {
      act(() => useMissionStore.setState({ phase: 'active' }))
      expect(getButton('[data-testid="settings-save"]').disabled).toBe(true)
      expect(document.body.textContent).toContain('Maps can only be saved between missions')
    } finally { act(() => useMissionStore.setState({ phase: 'idle' })) }

    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(mocks.saveAppSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        officialMaps: expect.objectContaining({
          sourceType: 'mapgenie_file',
          sourcePath: '/Volumes/team/mountainrescue_org.txt',
          packages: [
            expect.objectContaining({
              sourceType: 'mbtiles',
              mapId: 'official_discovery_topo',
              packagePath: '/Users/test/Library/Application Support/SAR Tracker/official-map-packages/official_discovery_topo.mbtiles',
            }),
          ],
        }),
      }),
    )
  })

  it('lets an Electron admin remove a registered official map package before saving', async () => {
    const onClose = vi.fn()
    const { SettingsWorkspace } = await import('../../src/components/settings-workspace')
    mocks.loadAppSettings.mockResolvedValue({
      ...DEFAULT_APP_SETTINGS,
      officialMaps: {
        ...DEFAULT_APP_SETTINGS.officialMaps,
        packages: [
          {
            id: 'official_discovery_topo-ready',
            sourceType: 'mbtiles',
            mapId: 'official_discovery_topo',
            packagePath: '/private/app/official-map-packages/official_discovery_topo.mbtiles',
            status: 'ready',
            bounds: [-10.25, 51.85, -9.45, 52.35],
            minZoom: 9,
            maxZoom: 16,
            tileCount: 31_729,
            tileFormat: 'png',
            createdAt: '2026-06-05T10:00:00.000Z',
            verifiedAt: '2026-06-05T10:11:12.000Z',
            message: 'Official Discovery Topo package is ready.',
          },
        ],
      },
    })
    mocks.saveAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)
    mocks.isElectronRuntimeAvailable.mockReturnValue(true)

    render(React.createElement(SettingsWorkspace, { open: true, onClose }))
    await openSection('mapping')

    await waitForElement('[data-testid="remove-official-map-package-official_discovery_topo-ready"]')
    await act(async () => {
      getButton('[data-testid="remove-official-map-package-official_discovery_topo-ready"]').click()
    })
    await act(async () => {
      getButton('[data-testid="settings-save"]').click()
    })

    expect(mocks.saveAppSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        officialMaps: expect.objectContaining({
          packages: [],
        }),
      }),
    )
  })

  function arrangeDefaults(settings = DEFAULT_APP_SETTINGS): void {
    mocks.loadAppSettings.mockResolvedValue(settings)
    mocks.saveAppSettings.mockResolvedValue(settings)
    mocks.getAppRuntimeController.mockReturnValue(null)
    mocks.readCoordinateDisplayMode.mockReturnValue('wgs84_first')
    mocks.isTauriRuntimeAvailable.mockReturnValue(false)
  }

  function render(element: React.ReactElement): void {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(element)
    })
  }
})

async function waitForElement(selector: string): Promise<Element> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const element = document.querySelector(selector)
    if (element !== null) {
      return element
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  throw new Error(`Timed out waiting for ${selector}.`)
}

async function waitForEnabledButton(selector: string): Promise<HTMLButtonElement> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const element = document.querySelector(selector)
    if (element instanceof HTMLButtonElement && !element.disabled) {
      return element
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  throw new Error(`Timed out waiting for enabled button ${selector}.`)
}

function getButton(selector: string): HTMLButtonElement {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`Expected ${selector} to be a button.`)
  }
  return element
}

async function waitForTextArea(selector: string): Promise<HTMLTextAreaElement> {
  const element = await waitForElement(selector)
  if (!(element instanceof HTMLTextAreaElement)) {
    throw new Error(`Expected ${selector} to be a textarea.`)
  }
  return element
}

async function waitForInput(selector: string): Promise<HTMLInputElement> {
  const element = await waitForElement(selector)
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`Expected ${selector} to be an input.`)
  }
  return element
}

function setInputValue(input: HTMLInputElement, value: string): void {
  act(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function setTextAreaValue(input: HTMLTextAreaElement, value: string): void {
  act(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

/** Selects a Settings section from the menu once settings have loaded. */
async function openSection(section: string): Promise<void> {
  const button = await waitForElement(`[data-testid="settings-section-${section}"]`)
  await act(async () => {
    ;(button as HTMLButtonElement).click()
  })
  if (section === 'mapping') {
    await act(async () => vi.dynamicImportSettled())
    await waitForElement('[data-testid="official-map-package-status"]')
  }
  if (section === 'advanced') {
    await act(async () => vi.dynamicImportSettled())
    await waitForElement('[data-testid="settings-storage-location"]')
  }
}
