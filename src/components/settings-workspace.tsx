import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { LOGIN_DESTINATION_MESSAGE, reusesLoginElsewhere, trackingServerKey } from '../../shared/tracking-server.mjs'

import { getAppRuntimeController } from '../features/runtime/app-runtime-controller'
import { WorkspaceOverlay, WorkspaceHeader } from './workspace-overlay'
import {
  createSettingsDraft,
  type AppSettingsDraft,
  type CoordinateDisplayMode,
} from '../features/settings/settings-types'
import type { SettingsFocusTarget } from '../features/settings/settings-workspace-store'
import {
  HOSTED_TRACCAR_HTTPS_BASE_URL,
  formatRosterInput,
  type SettingsValidationContext,
  validateSettingsDraft,
} from '../features/settings/settings-validation'
import {
  SETTINGS_SECTIONS,
  countValidationErrorsBySection,
  initialSettingsSection,
  type SettingsSectionId,
} from '../features/settings/settings-sections'
import { hasAdminAccess } from '../features/admin-sign-off/admin-approval'
import { useSettingsAccess } from '../features/settings/use-settings-access'
import { describeTrackingStopOnSave } from '../features/settings/settings-save-intent'
import { hasTrackingServerMismatch, SERVER_MISMATCH_MESSAGE, SETTINGS_RETRY_MESSAGE, useSettingsApplyStore } from '../features/settings/settings-apply-store'
import { TRACKING_STOPPED_RECONNECT_MESSAGE } from '../features/tracking/stopped-tracking'
import { isTrackingStopped } from '../features/tracking/tracking-store'
import {
  loadAppSettings,
  saveAppSettings,
  saveOrdinarySettings,
  testTrackingConnection,
} from '../infrastructure/settings-store/tauri-settings-store'
import {
  persistCoordinateDisplayMode,
  readCoordinateDisplayMode,
} from '../lib/coordinate-preferences'
import { isTauriRuntimeAvailable } from '../lib/tauri-runtime'
import { useGroupListGap } from '../features/participants/use-group-list-gap'
import { trackingConnectionKeyOf, type TrackingConnectionKey } from '../features/settings/tracking-connection-key'
import { useMissionStore } from '../features/mission/mission-store'
import { useParticipantStore } from '../features/participants/participant-store'
import { catalogueOptionsForMissionPhase } from '../features/participants/start-participant-runtime'
import { LazyScreenBoundary } from './lazy-screen-boundary'
import { MapImportProgress, type MapSetupProgress } from './settings/map-import-progress'
import { MissionDefaultsSection } from './settings/mission-defaults-section'
import { SettingsApplyFailureNotice } from './settings/settings-apply-failure-notice'
import { SettingsSectionNav } from './settings/settings-section-nav'
import { TrackingSourcesSection } from './settings/tracking-sources-section'
import { WeatherLinksSection } from './settings/weather-links-section'

// Keep the package manager, its certificate tooling and rarely opened screens
// out of first paint.
const MappingSection = lazy(async () => ({
  default: (await import('./settings/mapping-section')).MappingSection,
}))

const AdvancedSection = lazy(async () => ({
  default: (await import('./settings/advanced-section')).AdvancedSection,
}))

const AdminSignOffPanel = lazy(async () => ({
  default: (await import('./settings/admin-sign-off-panel')).AdminSignOffPanel,
}))
const SettingsAccessPanel = lazy(async () => ({
  default: (await import('./settings/settings-access-panel')).SettingsAccessPanel,
}))

type SettingsWorkspaceProps = {
  readonly open: boolean
  readonly onClose: () => void
  /** Field to focus once settings have loaded, e.g. when a governance decision needs an admin. */
  readonly focusTarget?: SettingsFocusTarget | null
}

/** A save the operator must confirm because it would stop live tracking. */
type PendingTrackingStop = {
  readonly forceConnect: boolean
  readonly reason: string
}

const SETTINGS_WORKSPACE_TITLE_ID = 'settings-workspace-title'

/**
 * Renders the operator Settings workspace as a menu of five sections
 * [DON-343]. Edits in every section share one draft, so switching sections
 * never loses an edit and the unsaved-edits warning covers all of them.
 */
export function SettingsWorkspace({ open, onClose, focusTarget = null }: SettingsWorkspaceProps) {
  const [draft, setDraft] = useState<AppSettingsDraft | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [mapProgress, setMapProgress] = useState<MapSetupProgress | null>(null)
  const mapRequest = useRef<AbortController | null>(null)
  const importing = mapProgress !== null
  const access = useSettingsAccess(open || saving)
  const [testing, setTesting] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null)
  const [unusedRootsNotice, setUnusedRootsNotice] = useState<string | null>(null)
  const [coordinateDisplayMode, setCoordinateDisplayMode] = useState(readCoordinateDisplayMode)
  const availableTraccarGroups = useParticipantStore((state) => state.availableGroups)
  const traccarGroupListGap = useGroupListGap()
  // The saved (running) server and account the listed groups come from; a
  // default is saved with it [DON-402]. Never includes a secret.
  const [listedGroupsConnection, setListedGroupsConnection] = useState<TrackingConnectionKey | null>(null)
  const [savedBaseUrl, setSavedBaseUrl] = useState('')
  const hasSavedServer = trackingServerKey(savedBaseUrl) !== null
  const serverMismatch = useSettingsApplyStore(hasTrackingServerMismatch)
  const unfinished = useMissionStore((state) => state.phase !== 'idle')
  const traccarGroupsRefreshing = useParticipantStore((state) => state.catalogueRefreshing)
  const traccarGroupsRefreshError = useParticipantStore((state) => state.catalogueError)
  const [coordinatorRosterText, setCoordinatorRosterText] = useState('')
  const [adminRosterText, setAdminRosterText] = useState('')
  const [baselineCloseSnapshot, setBaselineCloseSnapshot] = useState<string | null>(null)
  const [protectedBaseline, setProtectedBaseline] = useState('')
  const [showDiscardConfirmation, setShowDiscardConfirmation] = useState(false)
  const [pendingTrackingStop, setPendingTrackingStop] = useState<PendingTrackingStop | null>(null)
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => initialSettingsSection(focusTarget))
  const settingsValidationContext = useMemo(createSettingsValidationContext, [])
  const adminSignOffRef = useRef<HTMLDivElement>(null)
  const feedbackRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (error && activeSection === 'mapping') feedbackRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error, activeSection])
  const settingsLoaded = open && !loading && draft !== null

  useEffect(() => {
    if (open) {
      setActiveSection(initialSettingsSection(focusTarget))
    }
  }, [open, focusTarget])

  useEffect(() => {
    if (settingsLoaded && focusTarget === 'admin-sign-off') adminSignOffRef.current?.focus()
  }, [settingsLoaded, focusTarget])

  // Re-read the Traccar groups each time Settings opens, so access granted on
  // the server since the last read shows here without a restart [DON-402].
  useEffect(() => {
    // Through the same acceptance path as the Start step: with no mission
    // running, the device list is refreshed with the groups [DON-402].
    if (open) {
      void useParticipantStore.getState().controller?.refreshCatalogue(
        catalogueOptionsForMissionPhase(useMissionStore.getState().phase),
      )
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)
    setFeedback(null)
    setPendingTrackingStop(null)

    void loadAppSettings()
      .then((settings) => {
        if (!cancelled) {
          const loadedDraft = createSettingsDraft(settings)
          const loadedCoordinateDisplayMode = readCoordinateDisplayMode()
          setRecoveryNotice(settings.settingsRecoveryNotice ?? null)
          setUnusedRootsNotice(settings.unusedMissionRootsNotice ?? null)
          setListedGroupsConnection(trackingConnectionKeyOf(settings.dataSource))
          setSavedBaseUrl(settings.dataSource.baseUrl)
          setDraft(loadedDraft)
          setCoordinatorRosterText(formatRosterInput(settings.missionDefaults.coordinatorRoster))
          setAdminRosterText(formatRosterInput(settings.missionDefaults.adminRoster))
          setCoordinateDisplayMode(loadedCoordinateDisplayMode)
          setBaselineCloseSnapshot(createSettingsCloseSnapshot(loadedDraft, loadedCoordinateDisplayMode))
          setProtectedBaseline(protectedSnapshot(loadedDraft))
          setShowDiscardConfirmation(false)
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(toErrorMessage(loadError))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [open])

  const validationErrors = useMemo(
    () => {
      if (draft === null) return {}
      const errors = validateSettingsDraft(draft, settingsValidationContext)
      return draft.dataSource.secretPresent && reusesLoginElsewhere(savedBaseUrl, draft.dataSource)
        ? { secretInput: LOGIN_DESTINATION_MESSAGE, ...errors } : errors
    },
    [draft, savedBaseUrl, settingsValidationContext],
  )
  const errorCounts = useMemo(() => countValidationErrorsBySection(validationErrors), [validationErrors])
  const protectedEdited = draft !== null && protectedSnapshot(draft) !== protectedBaseline
  // Weather links and coordinate display never need the passphrase, and saving
  // only them must not accept default settings after damage [DON-219].
  const ordinaryOnly = !protectedEdited && (access.locked ||
    (access.status !== null && recoveryNotice !== null && hasUnsavedSettingsDraft()))
  const blockingSections = SETTINGS_SECTIONS.filter((section) =>
    errorCounts[section.id] > 0 && (!ordinaryOnly || section.id === 'weather-links'))
  const hasValidationErrors = blockingSections.length > 0
  const pendingMap = draft?.officialMaps.packages.find((entry) => entry.status === 'pending')
  const mapSaveBlocked = Boolean(pendingMap && unfinished)
  const separateLogin = Boolean(pendingMap && (draft?.dataSource.secretInput.trim() || draft?.dataSource.clearSecret))

  return (
    <>
      <WorkspaceOverlay
        labelledBy={SETTINGS_WORKSPACE_TITLE_ID}
        open={open}
        onClose={handleRequestClose}
        maxWidth="max-w-5xl"
      >
        <WorkspaceHeader
          subtitle="Settings"
          titleId={SETTINGS_WORKSPACE_TITLE_ID}
          title="Operational Settings"
          onClose={handleRequestClose}
        />

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <SettingsSectionNav
            activeSection={activeSection}
            errorCounts={errorCounts}
            onSelect={setActiveSection}
          />
          <div
            className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-6"
            data-active-section={activeSection}
            data-testid="settings-workspace"
          >
            {loading || draft === null ? (
              <div className="sar-module p-5 text-sm text-stone-200">
                Loading settings…
              </div>
            ) : (
              <>
                {recoveryNotice === null ? null : (
                  <div
                    className="border border-amber-500/50 bg-amber-950/50 px-4 py-3 text-sm text-amber-100"
                    data-testid="settings-recovery-notice"
                    role="alert"
                  >
                    {recoveryNotice}
                  </div>
                )}
                {unusedRootsNotice === null ? null : (
                  <div
                    className="break-words border border-amber-500/50 bg-amber-950/50 px-4 py-3 text-sm text-amber-100"
                    data-testid="settings-unused-mission-roots-notice"
                    role="alert"
                  >
                    {unusedRootsNotice}
                  </div>
                )}
                {access.status === null ? null : (
                  <LazyScreenBoundary screen="Settings protection">
                    <SettingsAccessPanel request={access.request} status={access.status} />
                  </LazyScreenBoundary>
                )}
                {activeSection === 'mission-defaults' && hasAdminAccess() ? (
                  <div ref={adminSignOffRef} tabIndex={-1}>
                    <LazyScreenBoundary screen="Admin sign-off">
                      <AdminSignOffPanel settingsState={access.status?.state ?? null} />
                    </LazyScreenBoundary>
                  </div>
                ) : null}
                <SectionHeading section={activeSection} />
                {renderActiveSection(draft)}
                {(error ?? feedback) ? (
                  <div
                    className={`border px-4 py-3 text-sm ${
                      error
                        ? 'border-rose-500/40 bg-rose-950/40 text-rose-200'
                        : 'border-emerald-500/30 bg-emerald-950/30 text-emerald-200'
                    }`}
                    data-testid="settings-feedback"
                    ref={feedbackRef}
                    role={error ? 'alert' : 'status'}
                  >
                    {error ?? feedback}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>

        <footer className="sar-workspace-footer flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-3">
            {mapProgress ? (
              <MapImportProgress progress={mapProgress} cancel={() => void cancelImport()} />
            ) : mapSaveBlocked ? (
              <p role="alert" className="text-sm font-bold text-amber-300">
                Maps can only be saved between missions. Remove the pending map in Mapping to save other changes.
              </p>
            ) : separateLogin ? (
              <p className="text-xs font-semibold text-rose-300" role="alert">
                Save tracking login changes separately. In Mapping, remove the pending map, save, then add it again.
              </p>
            ) : blockingSections.length > 0 ? (
              <p className="text-xs font-semibold text-rose-300" data-testid="settings-blocking-errors">
                Fix before saving: {blockingSections.map((section) => section.label).join(', ')}.
              </p>
            ) : pendingMap ? (
              <p role="status" className="text-xs font-semibold text-amber-300">Review coverage in Mapping before saving.</p>
            ) : (
              <p className="text-[11px] text-stone-500">
                Secrets stay out of mission SQLite and browser storage.
              </p>
            )}
            {showDiscardConfirmation ? (
              <div
                aria-describedby="settings-discard-confirmation-description"
                aria-labelledby="settings-discard-confirmation-title"
                className="border border-amber-500/50 bg-amber-950/50 p-3 text-sm text-amber-100"
                data-testid="settings-discard-confirmation"
                role="alertdialog"
              >
                <p className="font-semibold" id="settings-discard-confirmation-title">
                  Discard unsaved settings?
                </p>
                <p className="mt-1 text-xs text-amber-100/80" id="settings-discard-confirmation-description">
                  Unsaved operational settings will be lost.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    className="sar-button px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider"
                    data-testid="settings-keep-editing"
                    onClick={() => setShowDiscardConfirmation(false)}
                    type="button"
                  >
                    Keep Editing
                  </button>
                  <button
                    className="border border-rose-400/60 bg-rose-950/70 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-rose-100"
                    data-testid="settings-discard-changes"
                    disabled={importing || saving}
                    onClick={handleDiscardChanges}
                    type="button"
                  >
                    Discard Changes
                  </button>
                </div>
              </div>
            ) : null}
            {pendingTrackingStop !== null ? (
              <div
                aria-describedby="settings-stop-tracking-description"
                aria-labelledby="settings-stop-tracking-title"
                className="border border-rose-400/60 bg-rose-950/60 p-3 text-sm text-rose-50"
                data-testid="settings-stop-tracking-confirmation"
                role="alertdialog"
              >
                <p className="font-semibold" id="settings-stop-tracking-title">
                  Saving will stop live tracking.
                </p>
                <p className="mt-1 text-xs text-rose-50/85" id="settings-stop-tracking-description">
                  {pendingTrackingStop.reason} Saving these settings will stop live tracking now. Positions stop updating until tracking is switched back on.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    className="sar-button px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider"
                    data-testid="settings-stop-tracking-cancel"
                    onClick={() => setPendingTrackingStop(null)}
                    type="button"
                  >
                    Keep Editing
                  </button>
                  <button
                    className="border border-rose-400/60 bg-rose-900/80 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-rose-50 disabled:opacity-40"
                    data-testid="settings-stop-tracking-confirm"
                    disabled={saving || importing || mapSaveBlocked || separateLogin || hasValidationErrors}
                    onClick={() => {
                      const confirmed = pendingTrackingStop
                      setPendingTrackingStop(null)
                      void saveAndApply(confirmed.forceConnect)
                    }}
                    type="button"
                  >
                    Stop Tracking and Save
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-3 sm:justify-end">
            <button
              className="sar-button px-4 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
              data-testid="settings-test-connection"
              disabled={draft === null || testing || hasValidationErrors}
              onClick={() => {
                if (draft !== null) {
                  void handleTestConnection(draft)
                }
              }}
              type="button"
            >
              {testing ? 'Testing…' : 'Test Connection'}
            </button>
            <button
              className="sar-button px-4 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
              data-testid="settings-save"
              disabled={draft === null || saving || importing || mapSaveBlocked || separateLogin || hasValidationErrors}
              onClick={() => handleSave(false)}
              type="button"
            >
              {saving ? 'Saving…' : 'Save & Close'}
            </button>
            <button
              className="sar-action-primary px-4 py-2 text-[11px] font-bold uppercase tracking-wider transition disabled:opacity-40"
              data-testid="settings-save-connect"
              disabled={
                draft === null ||
                saving ||
                importing ||
                mapSaveBlocked ||
                separateLogin ||
                hasValidationErrors ||
                !draft.missionDefaults.autoRefreshEnabled
              }
              onClick={() => handleSave(true)}
              type="button"
            >
              {saving ? 'Saving…' : 'Save, Connect & Close'}
            </button>
          </div>
        </footer>
      </WorkspaceOverlay>
      <SettingsApplyFailureNotice />
    </>
  )

  /** Renders the fields of the section chosen in the menu. */
  function renderActiveSection(currentDraft: AppSettingsDraft) {
    switch (activeSection) {
      case 'mission-defaults':
        return (
          <fieldset className="space-y-6" disabled={access.locked}>
            <MissionDefaultsSection
              adminRosterText={adminRosterText}
              coordinatorRosterText={coordinatorRosterText}
              draft={currentDraft}
              onAdminRosterTextChange={setAdminRosterText}
              onCoordinatorRosterTextChange={setCoordinatorRosterText}
              setDraft={setDraft}
              validationErrors={validationErrors}
            />
          </fieldset>
        )
      case 'tracking-sources':
        return (
          <fieldset className="space-y-6" disabled={access.locked}>
            <TrackingSourcesSection
              serverLocked={unfinished && hasSavedServer}
              availableTraccarGroups={serverMismatch ? [] : availableTraccarGroups}
              draft={currentDraft}
              traccarGroupListGap={traccarGroupListGap}
              traccarGroupsConnection={listedGroupsConnection}
              traccarGroupsRefreshError={serverMismatch ? SERVER_MISMATCH_MESSAGE : traccarGroupsRefreshError}
              traccarGroupsRefreshing={traccarGroupsRefreshing}
              setDraft={setDraft}
              validationContext={settingsValidationContext}
              validationErrors={validationErrors}
            />
          </fieldset>
        )
      case 'mapping':
        return (
          <LazyScreenBoundary screen="Mapping settings">
            <Suspense fallback={<p>Loading mapping settings…</p>}>
              <MappingSection
                busy={saving || importing}
                locked={access.locked}
                onRefused={access.refresh}
                beginImport={() => {
                  if (mapRequest.current || useMissionStore.getState().phase !== 'idle') return null
                  const request = new AbortController()
                  mapRequest.current = request
                  setMapProgress({ phase: 'choose', completed: 0, total: null })
                  return request.signal
                }}
                onProgress={(progress) => {
                  if (progress === null) mapRequest.current = null
                  setMapProgress(progress)
                }}
                coordinateDisplayMode={coordinateDisplayMode}
                draft={currentDraft}
                onCoordinateDisplayModeChange={setCoordinateDisplayMode}
                onError={(message) => {
                  setError(message)
                  setFeedback(null)
                }}
                setDraft={setDraft}
                validationContext={settingsValidationContext}
              />
            </Suspense>
          </LazyScreenBoundary>
        )
      case 'weather-links':
        return (
          <WeatherLinksSection
            draft={currentDraft}
            setDraft={setDraft}
            validationErrors={validationErrors}
          />
        )
      case 'advanced':
        return (
          <LazyScreenBoundary screen="Advanced settings">
            <Suspense fallback={<p>Loading advanced settings…</p>}>
              <AdvancedSection
                locked={access.locked}
                draft={currentDraft}
                setDraft={setDraft}
                validationErrors={validationErrors}
              />
            </Suspense>
          </LazyScreenBoundary>
        )
    }
  }

  async function handleTestConnection(currentDraft: AppSettingsDraft): Promise<void> {
    setTesting(true)
    setError(null)
    setFeedback(null)

    try {
      const result = await testTrackingConnection(currentDraft)
      if (result.ok) {
        setFeedback(result.message)
      } else {
        setError(result.message)
      }
    } catch (testError) {
      setError(toErrorMessage(testError))
    } finally {
      setTesting(false)
    }
  }

  function handleRequestClose(): void {
    if (importing) cancelImport()
    if (!hasUnsavedSettingsDraft()) {
      onClose()
      return
    }

    setShowDiscardConfirmation(true)
  }

  /** Clear a pending candidate before discarding the local draft. */
  async function handleDiscardChanges(): Promise<void> {
    if (pendingMap) {
      try {
        await window.sartrackerElectron?.discardOfficialMapPackageImport?.(pendingMap.packagePath)
      } catch {
        setError('Could not clear the pending map. Restart and check Settings before trying again.')
        return
      }
    }
    setShowDiscardConfirmation(false)
    onClose()
  }

  /** Return control immediately, even when the OS is still waiting for a removable drive. */
  function cancelImport(): void {
    if (!mapRequest.current) return
    mapRequest.current.abort()
    mapRequest.current = null
    setMapProgress(null)
    setError('Import cancelled. Saved maps unchanged. Cleanup may take a moment.')
    void window.sartrackerElectron?.cancelOfficialMapPackageImport?.().catch(() => {
      setError('Import stopped here. Restart SAR Tracker to clear the unfinished copy.')
    })
  }

  function hasUnsavedSettingsDraft(): boolean {
    if (draft === null || baselineCloseSnapshot === null) {
      return false
    }

    return createSettingsCloseSnapshot(draft, coordinateDisplayMode) !== baselineCloseSnapshot
  }

  /**
   * Starts a save, first asking the operator when the saved settings would
   * stop a tracking connection that is live now [DON-352, audit M-67].
   */
  function handleSave(forceConnect: boolean): void {
    if (draft === null) {
      return
    }
    if (access.locked && protectedEdited) {
      setFeedback(null)
      setError('Enter the settings passphrase above to save these changes. Your edits are kept.')
      return
    }
    const controller = getAppRuntimeController()
    const stopReason = controller?.isTrackingConnected() === true ? describeTrackingStopOnSave(draft) : null
    if (stopReason !== null) {
      setShowDiscardConfirmation(false)
      setPendingTrackingStop({ forceConnect, reason: stopReason })
      return
    }
    void saveAndApply(forceConnect)
  }

  /**
   * Saves the draft, closes Settings, then applies the saved settings to the
   * running app. A failure to apply is shown to the operator after Settings
   * has closed, never only logged.
   */
  async function saveAndApply(forceConnect: boolean): Promise<void> {
    if (draft === null || saving || importing || mapSaveBlocked || separateLogin || hasValidationErrors) {
      return
    }

    setSaving(true)
    setError(null)
    setFeedback(null)

    let endChange: (() => void) | undefined
    try {
      endChange = useParticipantStore.getState().controller?.beginTrackingChange()
      const saved = await (ordinaryOnly ? saveOrdinarySettings(draft) : saveAppSettings(draft))
      setSavedBaseUrl(saved.dataSource.baseUrl)
      setRecoveryNotice(saved.settingsRecoveryNotice ?? null)
      setUnusedRootsNotice(saved.unusedMissionRootsNotice ?? null)
      const savedMode = readCoordinateDisplayMode()
      const displaySaved = coordinateDisplayMode === savedMode || persistCoordinateDisplayMode(coordinateDisplayMode)
      const savedDraft = createSettingsDraft(saved)
      setDraft(savedDraft)
      setBaselineCloseSnapshot(createSettingsCloseSnapshot(savedDraft, displaySaved ? coordinateDisplayMode : savedMode))
      setProtectedBaseline(protectedSnapshot(savedDraft))
      setShowDiscardConfirmation(false)
      const controller = getAppRuntimeController()
      if (displaySaved) onClose()
      else setError('Your other settings were saved, but the coordinate display could not be saved on this computer. Check free disk space and save again, or choose the earlier display.')
      if (isTrackingStopped()) {
        useSettingsApplyStore.getState().reportFailure(
          `Settings were saved but not applied. ${TRACKING_STOPPED_RECONNECT_MESSAGE}`,
        )
      } else if (controller !== null) {
        const releaseSave = endChange
        window.setTimeout(() => {
          controller.reloadSettings({ forceConnect }).then(
            () => useSettingsApplyStore.getState().clearFailure(),
            (reloadError: unknown) => {
              console.error('Runtime settings reload failed after saving settings.', reloadError)
              useSettingsApplyStore.getState().reportFailure(
                `Settings were saved but could not be applied to the running app: ${toErrorMessage(reloadError)} ${SETTINGS_RETRY_MESSAGE}`,
              )
            },
          ).finally(releaseSave)
        }, 0)
        endChange = undefined
      }
    } catch (saveError) {
      setError(toErrorMessage(saveError))
      // Access may have ended while this was saving.
      access.refresh()
    } finally {
      endChange?.()
      setSaving(false)
    }
  }
}

/** The open section's title and what it holds. */
function SectionHeading({ section }: { readonly section: SettingsSectionId }) {
  const definition = SETTINGS_SECTIONS.find((candidate) => candidate.id === section)
  if (definition === undefined) {
    return null
  }
  return (
    <div data-testid="settings-section-heading">
      <h3 className="text-sm font-bold uppercase tracking-wider text-stone-100">{definition.label}</h3>
      <p className="sar-helper-text mt-1">{definition.description}</p>
    </div>
  )
}

/**
 * Creates the normalized snapshot used to decide whether closing Settings would
 * discard operator edits.
 */
function createSettingsCloseSnapshot(
  draft: AppSettingsDraft,
  coordinateDisplayMode: CoordinateDisplayMode,
): string {
  return JSON.stringify({
    draft,
    coordinateDisplayMode,
  })
}

/** Everything in the draft that needs the settings passphrase once it is set up. */
function protectedSnapshot(draft: AppSettingsDraft): string {
  return JSON.stringify({ ...draft, weather: null })
}

function createSettingsValidationContext(): SettingsValidationContext | undefined {
  if (typeof window === 'undefined' || isTauriRuntimeAvailable()) {
    return undefined
  }

  if (window.location.protocol !== 'https:') {
    return undefined
  }

  return {
    hostedBrowserMode: true,
    hostedRecommendedBaseUrl: HOSTED_TRACCAR_HTTPS_BASE_URL,
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
    : 'Something went wrong.'
}
