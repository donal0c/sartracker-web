const {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { monitorEventLoopDelay } = require('node:perf_hooks')
const { randomUUID } = require('node:crypto')
const { fileURLToPath, pathToFileURL } = require('node:url')

let startupWindowReady = false

const { createElectronSettingsStore } = require('./settings-store.cjs')
const { createGpxWatchedFolderStore } = require('./gpx-watched-folder-store.cjs')
const { registerGpxWatchedFolderHandlers } = require('./gpx-watched-folder-ipc.cjs')
const { resolveAllowedWeatherUrl } = require('./external-url-policy.cjs')
const { installOperatorManual, isManualWindow } = require('./operator-manual.cjs')
const { createElectronRuntimeFiles } = require('./runtime-files.cjs')
const { createElectronMissionStore } = require('./mission-store.cjs')
const { liveStorageFailure } = require('./live-mission-storage.cjs')
const { projectCoverageRendererFailure } = require('./coverage-renderer-failure.cjs')
const { applyGpuRenderingPreference, relaunchWithSoftwareRendering } = require('./gpu-rendering-preference.cjs')
const { requestRelaunch } = require('./app-relaunch.cjs')
const {
  TEMPORARY_PROFILE_PREFIX,
  checkProfileWritable,
  describeUnwritableProfile,
  removeStaleTemporaryProfiles,
} = require('./profile-writability.cjs')
const {
  registerBreadcrumbQueryIpcHandlers,
  registerExactBreadcrumbDotQueryIpcHandlers,
} = require('./breadcrumb-query-ipc.cjs')
const {
  registerMissionReviewReadQueryIpcHandlers,
} = require('./mission-review-read-query-ipc.cjs')
const {
  registerMissionReplayQueryIpcHandlers,
} = require('./mission-replay-query-ipc.cjs')
const { registerNewDrawingSaveIpcHandler } = require('./new-drawing-save-ipc.cjs')
const {
  registerOutingFixSummaryIpcHandlers,
} = require('./outing-fix-summary-ipc.cjs')
const { registerCoverageIpcHandlers } = require('./coverage-ipc.cjs')
const { registerMissionArchiveIpcHandlers } = require('./mission-archive-ipc.cjs')
const { registerArchiveReviewIpcHandlers } = require('./archive-review-ipc.cjs')
const { registerWhat3words } = require('./what3words.cjs')
const { createAdminAuthority } = require('./admin-authority.cjs')
const { createSettingsAccess } = require('./settings-access.cjs')
const { fetchFromSameServer } = require('./traccar-fetch.cjs')
const {
  openVerifiedRestoredAttachment,
} = require('./archive-review-attachment-opener.cjs')
const {
  createArchiveReviewDesktopOpener,
} = require('./archive-review-desktop-opener.cjs')
const {
  createMarkerAttachmentViewer,
  registerMarkerAttachmentOpenHandler,
} = require('./marker-attachment-viewer.cjs')
const {
  createArchiveReviewSessionManager,
} = require('./archive-review-sessions.cjs')
const {
  startInterruptedMissionCleanupRecovery,
} = require('./archive-cleanup-startup.cjs')
const { createElectronFileSystem } = require('./file-system.cjs')
const { withTestMapPackageDialog } = require('./test-map-package-dialog.cjs')
const { registerGpxEvidenceImportHandler } = require('./gpx-evidence-import-ipc.cjs')
const { createElectronOfficialMapProxy } = require('./official-map-proxy.cjs')
const { createCrashLog, isRendererFaultReason } = require('./crash-log.cjs')
const { createStartupEvidenceService } = require('./startup-evidence-service.cjs')
const {
  closeStartupFailureWindows,
  showStartupFailureWindow,
} = require('./startup-failure-window.cjs')
const {
  RENDERER_MOUNT_STAGE,
  createRendererMountGate,
} = require('./renderer-mount-gate.cjs')
const { createTerminalFaultState } = require('./terminal-fault-state.cjs')
const {
  STARTUP_RESPONSE_TIMEOUT_MS,
  createStartupWatchdog,
  StartupTimeoutError,
} = require('./startup-watchdog.cjs')
const C01_STARTUP_RESPONSE_TIMEOUT_MS = STARTUP_RESPONSE_TIMEOUT_MS
const EVIDENCE_WRITE_TIMEOUT_MS = C01_STARTUP_RESPONSE_TIMEOUT_MS
const { createStorageDiagnostics } = require('./storage-diagnostics.cjs')
const { missionCounterContext } = require('./mission-counter-context.cjs')
const { applyTrackingSoakRuntimeOverride } = require('./tracking-soak-validation.cjs')
const {
  RENDERER_TEARDOWN_REQUEST_CHANNEL,
  createRendererTeardownCoordinator,
} = require('./renderer-teardown-coordinator.cjs')

const TRACCAR_REQUEST_CHANNEL = 'sartracker:traccar-http-request'
const TRACCAR_CANCEL_CHANNEL = 'sartracker:traccar-http-cancel'
const { createTraccarRequests } = require('./traccar-requests.cjs')
const LOAD_SETTINGS_CHANNEL = 'sartracker:load-app-settings'
const SAVE_SETTINGS_CHANNEL = 'sartracker:save-app-settings'
const SAVE_ORDINARY_SETTINGS_CHANNEL = 'sartracker:save-ordinary-settings'
const LOAD_SETTINGS_ACCESS_CHANNEL = 'sartracker:load-settings-access'
const LOAD_TEMPORARY_LOGIN_CHANNEL = 'sartracker:load-temporary-tracking-login'
const TEMPORARY_LOGIN_CHANNEL = 'sartracker:temporary-tracking-login'
const SETTINGS_ACCESS_CHANNEL = 'sartracker:settings-access'
const ADMIN_ACCESS_CHANNEL = 'sartracker:admin-access'
const TEST_TRACKING_CONNECTION_CHANNEL = 'sartracker:test-tracking-connection'
const LOAD_RUNTIME_BOOTSTRAP_CHANNEL = 'sartracker:load-runtime-bootstrap-settings'
const READ_TRACKING_CACHE_CHANNEL = 'sartracker:read-tracking-cache'
const WRITE_TRACKING_CACHE_CHANNEL = 'sartracker:write-tracking-cache'
const EXPORT_DIAGNOSTICS_REPORT_CHANNEL = 'sartracker:export-diagnostics-report'
const EXPORT_SUPPORT_BUNDLE_CHANNEL = 'sartracker:export-support-bundle'
const READ_CRASH_RECOVERY_STATE_CHANNEL = 'sartracker:read-crash-recovery-state'
const RECORD_DIAGNOSTIC_EVENT_CHANNEL = 'sartracker:record-diagnostic-event'
const CHOOSE_GPX_FILE_PATHS_CHANNEL = 'sartracker:choose-gpx-file-paths'
const CHOOSE_GPX_DIRECTORY_PATH_CHANNEL = 'sartracker:choose-gpx-directory-path'
const CHOOSE_OFFICIAL_MAP_SOURCE_FILE_PATH_CHANNEL = 'sartracker:choose-official-map-source-file-path'
const CHOOSE_OFFICIAL_MAP_PACKAGE_PATH_CHANNEL = 'sartracker:choose-official-map-package-path'
const IMPORT_OFFICIAL_MAP_PACKAGE_CHANNEL = 'sartracker:import-official-map-package'
const MAP_IMPORT_PROGRESS = 'sartracker:official-map-package-progress'
const CANCEL_MAP_IMPORT = 'sartracker:cancel-official-map-package-import'
const DISCARD_MAP_IMPORT = 'sartracker:discard-official-map-package-import'
const LIST_GPX_DIRECTORY_PATHS_CHANNEL = 'sartracker:list-gpx-directory-paths'
const LIST_WATCHED_GPX_DIRECTORY_PATHS_CHANNEL = 'sartracker:list-watched-gpx-directory-paths'
const INGEST_MARKER_ATTACHMENT_CHANNEL = 'sartracker:ingest-marker-attachment'
const OPEN_EXTERNAL_PATH_CHANNEL = 'sartracker:open-external-path'
const OPEN_EXTERNAL_URL_CHANNEL = 'sartracker:open-external-url'
const READ_GPU_RENDERING_STATE_CHANNEL = 'sartracker:gpu:read-rendering-state'
const RESTART_WITH_SOFTWARE_RENDERING_CHANNEL = 'sartracker:gpu:restart-with-software-rendering'
const FETCH_OFFICIAL_MAP_TILE_CHANNEL = 'sartracker:fetch-official-map-tile'
const CHECK_OFFICIAL_MAP_VIEW_CHANNEL = 'sartracker:check-official-map-view'
const OFFICIAL_MAP_PACKAGES_CHANGED_CHANNEL = 'sartracker:official-map-packages-changed'
const COVERAGE_CHANGED_CHANNEL = 'sartracker:coverage-changed'
const COVERAGE_RENDERER_FAILED_CHANNEL = 'sartracker:coverage-renderer-failed'
const MAX_TRACCAR_PROXY_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_MISSION_NAME_BYTES = 1_024
const MAX_MISSION_START_TIME_BYTES = 64
const MAX_MISSION_NOTES_BYTES = 2_000
const ARCHIVE_REVIEW_CHANNELS = Object.freeze({
  open: 'sartracker:archive-review:open',
  close: 'sartracker:archive-review:close',
  cancel: 'sartracker:archive-review:cancel',
  read: 'sartracker:archive-review:read',
  mutationDenied: 'sartracker:archive-review:mutation-denied',
})

/** Creates the sole production process primitive authorized for archive correction. */
function createArchiveCorrectionUtilityProcess(input) {
  return utilityProcess.fork(input.modulePath, [], {
    cwd: input.cwd,
    serviceName: input.serviceName,
    stdio: 'ignore',
    allowLoadingUnsignedLibraries: false,
  })
}

const MISSION_STORE_CHANNELS = {
  info: 'sartracker:mission-store:info',
  syncBackup: 'sartracker:mission-store:sync-backup',
  issueMissionArchiveRecoveryCode: 'sartracker:mission-store:issue-archive-recovery-code',
  listMissionArchives: 'sartracker:mission-store:list-mission-archives',
  verifyMissionArchive: 'sartracker:mission-store:verify-mission-archive',
  getMissionCleanupEligibility: 'sartracker:mission-store:get-mission-cleanup-eligibility',
  startMissionCleanup: 'sartracker:mission-store:start-mission-cleanup',
  resumeMissionCleanup: 'sartracker:mission-store:resume-mission-cleanup',
  cancelMissionArchiveOperation: 'sartracker:mission-store:cancel-mission-archive-operation',
  createMission: 'sartracker:mission-store:create-mission',
  createOuting: 'sartracker:mission-store:create-outing',
  endOuting: 'sartracker:mission-store:end-outing',
  renameOuting: 'sartracker:mission-store:rename-outing',
  editOutingBoundaries: 'sartracker:mission-store:edit-outing-boundaries',
  listOutings: 'sartracker:mission-store:list-outings',
  readOutingFixSummary: 'sartracker:mission-store:read-outing-fix-summary',
  cancelOutingFixSummary: 'sartracker:mission-store:cancel-outing-fix-summary',
  selectMissionParticipants: 'sartracker:mission-store:select-mission-participants',
  addMissionParticipant: 'sartracker:mission-store:add-mission-participant',
  resolveLegacyParticipantRoster: 'sartracker:mission-store:resolve-legacy-participant-roster',
  removeMissionParticipant: 'sartracker:mission-store:remove-mission-participant',
  listMissionParticipants: 'sartracker:mission-store:list-mission-participants',
  recordGroupMembershipEvents: 'sartracker:mission-store:record-group-membership-events',
  listGroupMembershipEvents: 'sartracker:mission-store:list-group-membership-events',
  upsertParticipantBackfillCheckpoint: 'sartracker:mission-store:upsert-participant-backfill-checkpoint',
  listParticipantBackfillCheckpoints: 'sartracker:mission-store:list-participant-backfill-checkpoints',
  listParticipantHistoryExclusions: 'sartracker:mission-store:list-participant-history-exclusions',
  upsertDevice: 'sartracker:mission-store:upsert-device',
  upsertDevicesBulk: 'sartracker:mission-store:upsert-devices-bulk',
  getDevice: 'sartracker:mission-store:get-device',
  listDevices: 'sartracker:mission-store:list-devices',
  addPosition: 'sartracker:mission-store:add-position',
  addPositionsBulk: 'sartracker:mission-store:add-positions-bulk',
  persistTrackingPositionsBulk: 'sartracker:mission-store:persist-tracking-positions-bulk',
  persistTrackingHistoryBatch: 'sartracker:mission-store:persist-tracking-history-batch',
  listPositions: 'sartracker:mission-store:list-positions',
  listRecentPositions: 'sartracker:mission-store:list-recent-positions',
  startBreadcrumbQuery: 'sartracker:mission-store:start-breadcrumb-query',
  readBreadcrumbQueryFrame: 'sartracker:mission-store:read-breadcrumb-query-frame',
  finishBreadcrumbQuery: 'sartracker:mission-store:finish-breadcrumb-query',
  cancelBreadcrumbQuery: 'sartracker:mission-store:cancel-breadcrumb-query',
  listExactBreadcrumbDotPage: 'sartracker:mission-store:list-exact-breadcrumb-dot-page',
  cancelExactBreadcrumbDotQuery: 'sartracker:mission-store:cancel-exact-breadcrumb-dot-query',
  readBreadcrumbRemovals: 'sartracker:mission-store:read-breadcrumb-removals',
  previewBreadcrumbRemoval: 'sartracker:mission-store:preview-breadcrumb-removal',
  cancelBreadcrumbRemovalPreview: 'sartracker:mission-store:cancel-breadcrumb-removal-preview',
  confirmBreadcrumbRemoval: 'sartracker:mission-store:confirm-breadcrumb-removal',
  restoreBreadcrumbRemoval: 'sartracker:mission-store:restore-breadcrumb-removal',
  readCoverageManifest: 'sartracker:mission-store:read-coverage-manifest',
  readCoverageChunk: 'sartracker:mission-store:read-coverage-chunk',
  readCoverageClaim: 'sartracker:mission-store:read-coverage-claim',
  syncCoverageTileCatalog: 'sartracker:mission-store:sync-coverage-tile-catalog',
  activateCoverageTileCatalog: 'sartracker:mission-store:activate-coverage-tile-catalog',
  finalizeCoverageTileCatalog: 'sartracker:mission-store:finalize-coverage-tile-catalog',
  discardCoverageTileCatalog: 'sartracker:mission-store:discard-coverage-tile-catalog',
  readCoverageTile: 'sartracker:mission-store:read-coverage-tile',
  cancelCoverageTileRead: 'sartracker:mission-store:cancel-coverage-tile-read',
  cancelCoverageQuery: 'sartracker:mission-store:cancel-coverage-query',
  listTrackingHistoryCheckpoints: 'sartracker:mission-store:list-tracking-history-checkpoints',
  countPositions: 'sartracker:mission-store:count-positions',
  latestPositions: 'sartracker:mission-store:latest-positions',
  listMissionEvents: 'sartracker:mission-store:list-mission-events',
  listAuditEvents: 'sartracker:mission-store:list-audit-events',
  readMissionReview: 'sartracker:mission-store:read-mission-review',
  cancelMissionReviewRead: 'sartracker:mission-store:cancel-mission-review-read',
  readMissionReplay: 'sartracker:mission-store:read-mission-replay',
  readMissionReplayTrackChunk: 'sartracker:mission-store:read-mission-replay-track-chunk',
  readMissionReplayObjectChunk: 'sartracker:mission-store:read-mission-replay-object-chunk',
  readMissionReplayFilterPage: 'sartracker:mission-store:read-mission-replay-filter-page',
  finishMissionReplayMapLoad: 'sartracker:mission-store:finish-mission-replay-map-load',
  assignGpxImportToOuting: 'sartracker:mission-store:assign-gpx-import-to-outing',
  listGpxAreaLinks: 'sartracker:mission-store:list-gpx-area-links',
  saveGpxAreaLink: 'sartracker:mission-store:save-gpx-area-link',
  cancelMissionReplay: 'sartracker:mission-store:cancel-mission-replay',
  listIngestAnomalies: 'sartracker:mission-store:list-ingest-anomalies',
  recordIngestRejections: 'sartracker:mission-store:record-ingest-rejections',
  recordIngestEvidenceLoss: 'sartracker:mission-store:record-ingest-evidence-loss',
  setRendererEvidencePending: 'sartracker:mission-store:set-renderer-evidence-pending',
  acknowledgeIngestEvidenceLoss: 'sartracker:mission-store:acknowledge-ingest-evidence-loss',
  getIngestEvidenceHealth: 'sartracker:mission-store:get-ingest-evidence-health',
  upsertMarker: 'sartracker:mission-store:upsert-marker',
  getMarker: 'sartracker:mission-store:get-marker',
  listMarkers: 'sartracker:mission-store:list-markers',
  deleteMarker: 'sartracker:mission-store:delete-marker',
  upsertDrawing: 'sartracker:mission-store:upsert-drawing',
  createDrawingShown: 'sartracker:mission-store:create-drawing-shown',
  getDrawing: 'sartracker:mission-store:get-drawing',
  listDrawings: 'sartracker:mission-store:list-drawings',
  deleteDrawing: 'sartracker:mission-store:delete-drawing',
  upsertHelicopter: 'sartracker:mission-store:upsert-helicopter',
  listHelicopters: 'sartracker:mission-store:list-helicopters',
  deleteHelicopter: 'sartracker:mission-store:delete-helicopter',
  upsertGpxImport: 'sartracker:mission-store:upsert-gpx-import',
  listGpxImports: 'sartracker:mission-store:list-gpx-imports',
  listGpxImportPage: 'sartracker:mission-store:list-gpx-import-page',
  listGpxImportIssues: 'sartracker:mission-store:list-gpx-import-issues',
  deleteGpxImport: 'sartracker:mission-store:delete-gpx-import',
  listRetiredGpxPage: 'sartracker:mission-store:list-retired-gpx-page',
  restoreGpxImport: 'sartracker:mission-store:restore-gpx-import',
  listGpxImportRevisions: 'sartracker:mission-store:list-gpx-import-revisions',
  listGpxImportRevisionPage: 'sartracker:mission-store:list-gpx-import-revision-page',
  listGpxMapProjectionPage: 'sartracker:mission-store:list-gpx-map-projection-page',
  importGpxEvidencePaths: 'sartracker:mission-store:import-gpx-evidence-paths',
  updateGpxImportPresentation: 'sartracker:mission-store:update-gpx-import-presentation',
  upsertSearchArea: 'sartracker:mission-store:upsert-search-area',
  listSearchAreas: 'sartracker:mission-store:list-search-areas',
  retireSearchArea: 'sartracker:mission-store:retire-search-area',
  upsertSearchAssignment: 'sartracker:mission-store:upsert-search-assignment',
  listSearchAssignments: 'sartracker:mission-store:list-search-assignments',
  upsertSearchPass: 'sartracker:mission-store:upsert-search-pass',
  listSearchPasses: 'sartracker:mission-store:list-search-passes',
  listSearchOperationPage: 'sartracker:mission-store:list-search-operation-page',
  getMission: 'sartracker:mission-store:get-mission',
  listMissions: 'sartracker:mission-store:list-missions',
  getActiveMission: 'sartracker:mission-store:get-active-mission',
  getRecoverableMission: 'sartracker:mission-store:get-recoverable-mission',
  pauseMission: 'sartracker:mission-store:pause-mission',
  resumeMission: 'sartracker:mission-store:resume-mission',
  holdMissionForRecovery: 'sartracker:mission-store:hold-mission-for-recovery',
  resumeRecoveredMission: 'sartracker:mission-store:resume-recovered-mission',
  finishMission: 'sartracker:mission-store:finish-mission',
  finalizeMission: 'sartracker:mission-store:finalize-mission',
  unlockFinalizedMission: 'sartracker:mission-store:unlock-finalized-mission',
  restoreMissionForCorrection: 'sartracker:mission-store:restore-mission-for-correction',
}

const LAYER_CATALOG_STORE_CHANNELS = {
  listMetadata: 'sartracker:layer-catalog-store:list-metadata',
  upsertMetadata: 'sartracker:layer-catalog-store:upsert-metadata',
  clearMetadata: 'sartracker:layer-catalog-store:clear-metadata',
  patchMetadata: 'sartracker:layer-catalog-store:patch-metadata',
}

const validationUserDataPath = process.env.SARTRACKER_ELECTRON_USER_DATA_PATH
if (validationUserDataPath !== undefined && validationUserDataPath.trim() !== '') {
  app.setPath('userData', path.resolve(validationUserDataPath))
}

// Chromium reads GPU switches only before ready, so the operator's remembered
// software-rendering choice is applied here and logged once logs exist [DON-288].
const launchUserDataPath = app.getPath('userData')
const gpuRenderingPreference = applyGpuRenderingPreference(app, launchUserDataPath)

// Reject an unwritable or unsafe recording location before taking the lock
// or starting a session. Only the failure window may use a temporary profile.
const profileFailure = (() => {
  const result = checkProfileWritable(launchUserDataPath)
  const error = result.writable
    ? liveStorageFailure(launchUserDataPath)
    : createUnwritableProfileError({ userDataPath: launchUserDataPath, code: result.code })
  if (!error) return null
  removeStaleTemporaryProfiles(os.tmpdir(), Date.now())
  try {
    app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PROFILE_PREFIX)))
  } catch {
    // No temporary profile either (for example the disk is full): Chromium
    // cannot show a window, so use the native error box and stop here.
    try { dialog.showErrorBox('SAR Tracker cannot start', error.operatorMessage) } catch { /* exit code still reports it */ }
    app.exit(1)
    return { error, blocked: true }
  }
  return { error, blocked: false }
})()

const electronRuntimeContext = {
  reporting: null,
  crashLog: null,
  runtimeLog: null,
  startupEvidenceService: null,
  officialMapProxy: null,
  mapInstaller: null,
  archiveReviewSessionManager: null,
  archiveReviewRendererLossFence: null,
  archiveCleanupStartupRecovery: null,
  stopEventLoopDiagnostics: null,
  rendererTeardownCoordinator: null,
}
const terminalFaultState = createTerminalFaultState()

const FATAL_RESTART_BLOCKED_NOTICE = Object.freeze({
  title: 'SAR Tracker could not restart safely',
  message: 'Pending tracking evidence could not be marked safely after the fatal runtime fault. SAR Tracker has kept the current process open and will not relaunch automatically. Preserve the profile and contact support before forcing it closed.',
})
const FATAL_WRITER_UNREAPED_NOTICE = Object.freeze({
  title: 'SAR Tracker could not restart safely',
  message: 'The diagnostic writer could not be stopped after the fatal runtime fault. SAR Tracker has kept this process open and will not relaunch automatically. Do not launch another copy. Preserve the profile and contact support before forcing it closed.',
})
const STARTUP_WRITER_UNREAPED_NOTICE = Object.freeze({
  title: 'SAR Tracker could not close safely',
  message: 'The diagnostic writer could not be confirmed stopped after startup failed. SAR Tracker has kept this process open to protect the profile. Do not launch another copy. Preserve the profile and contact support before forcing this process closed.',
})
// A failed close must never leave the operator trusting a map that has stopped [audit B1].
const TRACKING_STOPPED_MESSAGE = 'TRACKING HAS STOPPED. New team positions are not being received or recorded, and changes may not be saved. Do not rely on the map.'
const CLOSE_AGAIN_ADVICE = 'Close SAR Tracker again to finish closing, then start it again to resume tracking.'
const TRACKING_UNAFFECTED_MESSAGE = 'This did not stop tracking.'

const QUIT_WRITER_UNREAPED_NOTICE = Object.freeze({
  title: 'SAR Tracker could not close safely',
  message: `${TRACKING_STOPPED_MESSAGE} The diagnostic writer could not be confirmed stopped while SAR Tracker was closing. SAR Tracker has kept this process open to protect the profile. Do not launch another copy. Preserve the profile and contact support before forcing this process closed.`,
})

// A refused quit has already closed the writer and other services, so the
// session is never resumed; it finishes closing when the work ends [DON-331].
const SHUTDOWN_BACKUP_IN_PROGRESS_NOTICE = Object.freeze({
  title: 'SAR Tracker is finishing a backup',
  message: `${TRACKING_STOPPED_MESSAGE} A backup copy of the mission was still being written when SAR Tracker was asked to close. Mission data already recorded is safe. SAR Tracker will close by itself as soon as the copy finishes. Do not start SAR Tracker again until it has closed. If it is still running after 10 minutes, restart the computer; the mission will reopen normally.`,
})
const SHUTDOWN_WORK_IN_PROGRESS_NOTICE = Object.freeze({
  title: 'SAR Tracker is still closing',
  message: `${TRACKING_STOPPED_MESSAGE} A background task did not stop in time while SAR Tracker was closing. Mission data already recorded is safe. SAR Tracker will close by itself as soon as the task finishes. Do not start SAR Tracker again until it has closed. If it is still running after 10 minutes, restart the computer; the mission will reopen normally.`,
})

configureLinuxSecretStorage()

const ownsSingleInstanceLock = profileFailure?.blocked !== true && app.requestSingleInstanceLock()
if (!ownsSingleInstanceLock) {
  if (profileFailure?.blocked !== true) app.quit()
} else {
  app.on('second-instance', () => {
    // A held process has no usable window to focus; repeat why it is open.
    if (terminalFaultState.notice !== null) {
      if (retryFailedShutdownWithoutWindow()) return
      showTerminalFaultNotice()
      return
    }
    focusExistingWindow()
  })
}

/**
 * Selects the secure freedesktop Secret Service backend before safeStorage is
 * initialized on Linux desktops.
 */
function configureLinuxSecretStorage() {
  if (process.platform !== 'linux') {
    return
  }

  if (
    typeof app.commandLine.hasSwitch === 'function' &&
    app.commandLine.hasSwitch('password-store')
  ) {
    return
  }

  app.commandLine.appendSwitch('password-store', 'gnome-libsecret')
}

/**
 * Creates the main SAR Tracker Electron validation window.
 */
async function createWindow(
  crashLog,
  runtimeLog,
  rendererTeardownCoordinator,
  archiveReviewSessionManager,
  startupWatchdog,
) {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 760,
    backgroundColor: '#050505',
    title: 'SAR Tracker Electron Validation',
    // Keep the startup window hidden until renderer availability and its
    // evidence-loss safety fence have both completed.
    show: startupWatchdog === undefined,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
    },
  })

  installWindowTeardownGuards(
    window,
    rendererTeardownCoordinator,
    archiveReviewSessionManager,
    runtimeLog,
  )

  if (crashLog !== undefined) {
    // A renderer crash leaves the operator with a blank or frozen window; record
    // it so the next launch can surface a recovery notice with the exit reason.
    window.webContents.on('render-process-gone', (_event, details) => {
      abandonMapImport(runtimeLog)
      // `clean-exit` fires on normal window teardown; only record genuine faults so a
      // normal quit never writes a spurious crash or trips the recovery notice.
      if (!isRendererFaultReason(details?.reason)) {
        return
      }
      const summary = `renderer ${details?.reason ?? 'gone'}${
        typeof details?.exitCode === 'number' ? ` (exit ${details.exitCode})` : ''
      }`
      const crashRecord = Promise.resolve(
        crashLog.record({ kind: 'render-process-gone', summary }),
      )
      const runtimeRecord = Promise.resolve(runtimeLog?.append({
        level: 'error',
        event: 'render_process_gone',
        fields: { reason: details?.reason ?? 'unknown', exitCode: details?.exitCode ?? null },
      }))
      const crashedSenderId = window.webContents.id
      const archiveCleanupPromise = archiveReviewSessionManager
        .closeForSender(crashedSenderId)
      const evidenceFence = Promise.all([
        rendererTeardownCoordinator.markRendererUnavailable(),
        crashRecord,
        runtimeRecord,
      ])
      const rendererLossFence = {
        senderId: crashedSenderId,
        sessionManager: archiveReviewSessionManager,
        archiveCleanupPromise,
        evidenceFence,
        retryPromise: null,
      }
      electronRuntimeContext.archiveReviewRendererLossFence = rendererLossFence
      // The session stays unclean even if a replacement window loads, so the
      // next launch still shows the crash-recovery notice [M-45].
      rendererFaultThisSession = true
      // Claimed before destroy so window-all-closed does not quit the app
      // while the replacement window is being prepared [M-45]. Each crash
      // holds its own claim until its recovery settles [DON-359].
      activeRendererWindowRecoveries += 1
      rendererCrashSequence += 1
      // A crashed WebContents has no renderer beforeunload fence. Destroy its
      // BrowserWindow synchronously so Cmd-R or a default reload cannot publish
      // a fresh renderer before sender-owned archive plaintext is swept.
      window.destroy()
      const archiveCleanup = archiveCleanupPromise.catch((error) => { throw asArchiveReviewCloseFailure(error) })
      void Promise.all([archiveCleanup, evidenceFence]).catch((error) => {
        // The crash itself ended tracking, whatever the cleanup managed [audit B1].
        reportUnsafeRendererTeardown(error, runtimeLog, { reporter: 'crash' })
      })
      void recoverOperationalWindowAfterCrash(details?.reason, runtimeLog)
    })
  }

  let rendererUrl
  const configuredRendererUrl = process.env.ELECTRON_RENDERER_URL
  if (configuredRendererUrl !== undefined && configuredRendererUrl.trim() !== '') {
    rendererUrl = withOptionalValidationQuery(configuredRendererUrl)
  } else {
    const indexUrl = pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html'))
    addValidationQueryIfRequested(indexUrl)
    rendererUrl = indexUrl.toString()
  }
  installOperatorManual({
    owner: window,
    BrowserWindow,
    rendererUrl,
    development: !app.isPackaged && Boolean(configuredRendererUrl?.trim()),
    reportFailure() {
      appendRuntimeEvent(runtimeLog, { level: 'error', event: 'operator_manual_failed', fields: {} })
      const message = 'The operator manual could not be opened.'
      const detail = 'Try More → Help again. If it still fails, ask support to check the installed manual.'
      void Promise.resolve()
        .then(() => dialog.showMessageBox(window, { type: 'error', message, detail }))
        .catch(() => {
          try {
            dialog.showErrorBox(message, detail)
          } catch {
            // The runtime log remains. Never escalate a Help notice to a fatal map fault.
          }
        })
    },
  })
  const loadRenderer = () => window.loadURL(rendererUrl)
  if (startupWatchdog === undefined) {
    await loadRenderer()
    await rendererTeardownCoordinator.markRendererAvailable()
  } else {
    // Listen before loading: the first screen can mount before the load
    // promise settles. A loaded page whose script never mounts stays blank, so
    // the shell is not revealed until the mount is confirmed [DON-354].
    const mountGate = createRendererMountGate({ ipcMain, webContents: window.webContents })
    try {
      await startupWatchdog.run('operational window content load', loadRenderer)
      await startupWatchdog.run(
        'operational renderer availability fence',
        () => rendererTeardownCoordinator.markRendererAvailable(),
      )
      await startupWatchdog.run(RENDERER_MOUNT_STAGE, () => mountGate.mounted)
    } finally {
      mountGate.dispose()
    }
    // The shell is usable only after the renderer safety fence succeeds. Stop
    // the startup budget immediately before revealing it so later work cannot
    // turn a visible, ready shell into a fatal startup timeout.
    startupWatchdog.dispose()
    window.show()
    startupWindowReady = true
  }
  return window
}

/**
 * Appends a runtime-log event without letting a log failure break the caller.
 * A failed write is reported on stderr so it is never silent.
 *
 * @param {{ append: (entry: object) => Promise<unknown> }} runtimeLog
 * @param {object} entry
 */
function appendRuntimeEvent(runtimeLog, entry) {
  void Promise.resolve()
    .then(() => runtimeLog.append(entry))
    .catch((error) => {
      console.error(`[runtime-log] Could not record ${entry.event}:`, error)
    })
}

/**
 * Builds the operator escalation for a map window that is alive but not
 * answering the close/quit drain [M-48]. The operator chooses to keep waiting
 * or to close now; closing now seals the loss of unconfirmed track points, so
 * the mission shows them as possibly missing rather than silently dropping them.
 *
 * @param {{ append: (entry: object) => Promise<unknown> }} runtimeLog
 * @returns {(input: { requestId: string, reason: string, webContents: unknown, signal: AbortSignal }) => Promise<'wait' | 'abandon'>}
 */
function createHungRendererEscalation(runtimeLog) {
  const fallbackShownFor = new Set()
  return async ({ requestId, reason, webContents, signal }) => {
    appendRuntimeEvent(runtimeLog, {
      level: 'warn',
      event: 'renderer_drain_overdue',
      fields: { requestId, reason },
    })
    const reloading = reason === 'renderer_reload'
    const action = reloading ? 'reload' : 'close'
    const actionNow = reloading ? 'Reload now' : 'Close now'
    // The owning window makes the macOS sheet asynchronous, so the abort
    // signal can dismiss it when a late drain arrives [DON-361].
    const owner = resolveOwningWindow(webContents)
    const options = {
      type: 'warning',
      title: 'SAR Tracker is not responding',
      message: `SAR Tracker's map window is not responding, so it cannot ${action} yet.`,
      detail: [
        'Wait gives it more time to save the latest track points.',
        `${actionNow} goes ahead anyway. Track points not yet saved for the active mission`,
        'will be marked as possibly missing.',
      ].join(' '),
      buttons: ['Wait', actionNow],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    }
    let response
    try {
      ;({ response } = owner === null
        ? await dialog.showMessageBox(options)
        : await dialog.showMessageBox(owner, options))
    } catch (error) {
      reportDrainEscalationFailure(runtimeLog, error, { requestId, reason }, fallbackShownFor)
      return 'wait'
    }
    if (response === 1) {
      appendRuntimeEvent(runtimeLog, {
        level: 'error',
        event: 'renderer_drain_abandoned',
        fields: { requestId, reason },
      })
      return 'abandon'
    }
    appendRuntimeEvent(runtimeLog, {
      level: 'warn',
      event: 'renderer_drain_wait_chosen',
      fields: { requestId, reason },
    })
    return 'wait'
  }
}

/** Returns the live window that owns the renderer, or null when there is none. */
function resolveOwningWindow(webContents) {
  try {
    const owner = BrowserWindow.fromWebContents?.(webContents) ?? null
    return owner !== null && !owner.isDestroyed?.() ? owner : null
  } catch {
    return null
  }
}

/**
 * Logs a failed hung-renderer question and shows a blocking error box once per
 * request, so the operator learns why the window will not close [DON-361].
 */
function reportDrainEscalationFailure(runtimeLog, error, context, fallbackShownFor) {
  appendRuntimeEvent(runtimeLog, {
    level: 'error',
    event: 'renderer_drain_escalation_failed',
    fields: {
      requestId: context.requestId,
      reason: context.reason,
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    },
  })
  if (fallbackShownFor.has(context.requestId)) return
  fallbackShownFor.add(context.requestId)
  try {
    dialog.showErrorBox(
      'SAR Tracker is not responding',
      [
        "SAR Tracker's map window is not responding and the question about it could not be shown.",
        'SAR Tracker will keep waiting for it to save the latest track points.',
        'If it stays stuck, force quit SAR Tracker; unsaved track points will then be marked as possibly missing.',
      ].join(' '),
    )
  } catch {
    // The runtime log entry above is the remaining record.
  }
}

/** The incoming renderer cannot adopt progress or an unsaved copy from the old window. */
function abandonMapImport(runtimeLog) {
  void electronRuntimeContext.mapInstaller?.abandon().catch(() => {
    appendRuntimeEvent(runtimeLog, { level: 'warn', event: 'map_import_cleanup_failed', fields: {} })
  })
}

/**
 * Drains one window before it closes or reloads. The renderer drain ends
 * tracking for good, so Archive Review cleanup, which can fail, runs first
 * while tracking is still live. It runs again after the drain to cover a review
 * opened in between. A page load already issued finishes first, so the drain
 * reaches the page that stays and the load cannot undo it [audit B1].
 */
async function drainWindowForTeardown(
  window,
  reason,
  rendererTeardownCoordinator,
  archiveReviewSessionManager,
) {
  await awaitPageReplacement(window.webContents)
  await closeArchiveReviewFor(archiveReviewSessionManager, window)
  await stopRendererTracking(window, reason, rendererTeardownCoordinator)
  await closeArchiveReviewFor(archiveReviewSessionManager, window)
}

/**
 * Closes one window's Archive Review. An error without an archive code comes
 * from closing or sweeping its files, so it is named as that rather than being
 * mistaken for a failed evidence drain.
 */
async function closeArchiveReviewFor(archiveReviewSessionManager, window, ...options) {
  try {
    await archiveReviewSessionManager.closeForSender(window.webContents.id, ...options)
  } catch (error) {
    throw asArchiveReviewCloseFailure(error)
  }
}

/** Gives an uncoded Archive Review close failure the plaintext-cleanup code. */
function asArchiveReviewCloseFailure(error) {
  if (typeof error?.code === 'string' && /^ARCHIVE_(?:REVIEW|REGISTRY)_/u.test(error.code)) return error
  return Object.assign(new Error('Archive Review could not be closed.', { cause: error }), {
    code: 'ARCHIVE_REVIEW_PLAINTEXT_CLEANUP_FAILED',
  })
}

/**
 * Drains one page, then refuses it any new positions. The drain also ends when
 * the page never received the request or the operator stopped waiting for it, so
 * the refusal, not the page's answer, is what proves tracking stopped [audit B1].
 */
async function stopRendererTracking(window, reason, rendererTeardownCoordinator) {
  const { webContents } = window
  trackingStoppedRenderers.add(webContents)
  try {
    await rendererTeardownCoordinator.prepare(window, reason)
  } finally {
    trackingRefusedRenderers.add(webContents)
  }
}

/**
 * Stops tracking in a page that must not run it, and makes the page say so. The
 * request names no pending drain, so the coordinator ignores the answer.
 */
function announceTrackingStopped(webContents) {
  trackingStoppedRenderers.add(webContents)
  trackingRefusedRenderers.add(webContents)
  try {
    if (webContents.isDestroyed()) return
    webContents.send(RENDERER_TEARDOWN_REQUEST_CHANNEL, {
      requestId: randomUUID(),
      reason: TRACKING_STOPPED_REASON,
    })
  } catch {
    // Its position requests are refused, so it still cannot look live.
  }
}

/** True for a page that arrived after its load was given up on, or after services closed. */
function arrivedTooLate(webContents) {
  return missionServicesClosed || abandonedPageLoads.has(webContents)
}

/** Refuses one page's request that needs tracking to be running. */
function assertTrackingNotStopped(webContents) {
  if (missionServicesClosed || trackingRefusedRenderers.has(webContents)) {
    throw new Error('Tracking has stopped in this window. Close SAR Tracker, then start it again.')
  }
}

/**
 * Prevents renderer content from navigating the operational window.
 */
function installWindowTeardownGuards(
  window,
  rendererTeardownCoordinator,
  archiveReviewSessionManager,
  runtimeLog,
) {
  let closeAllowed = false
  let closeInProgress = false
  let allowNextUnload = false
  let reloadInProgress = false
  window.on('unresponsive', () => {
    appendRuntimeEvent(runtimeLog, { level: 'warn', event: 'renderer_unresponsive', fields: {} })
  })
  window.on('responsive', () => {
    appendRuntimeEvent(runtimeLog, { level: 'info', event: 'renderer_responsive', fields: {} })
  })
  window.on('close', (event) => {
    if (closeAllowed) return
    event.preventDefault()
    if (missionServicesClosed) {
      // The mission store can no longer record a drain, and this session is
      // never resumed: closing the window means finishing the quit [audit B1].
      app.quit()
      return
    }
    // A quit already under way drains and closes this window itself.
    if (closeInProgress || cleanExitInProgress) return
    closeInProgress = true
    void drainWindowForTeardown(
      window, 'window_close', rendererTeardownCoordinator, archiveReviewSessionManager,
    ).then(() => {
      if (quitOwnsTeardown()) {
        // Keep the window: if that quit fails it shows the operator why.
        closeInProgress = false
        return
      }
      allowNextUnload = true
      closeAllowed = true
      abandonMapImport(runtimeLog)
      window.close()
    }).catch((error) => {
      closeInProgress = false
      reportUnsafeRendererTeardown(error, runtimeLog, { reporter: 'window' })
    })
  })

  // However a page came to load, it must not look live once a quit has closed
  // the store or has given up waiting for it [audit B1].
  window.webContents.on('did-finish-load', () => {
    if (arrivedTooLate(window.webContents)) announceTrackingStopped(window.webContents)
  })

  window.webContents.on('will-navigate', (event, targetUrl) => {
    const currentUrl =
      typeof window.webContents.getURL === 'function' ? window.webContents.getURL() : ''
    if (!isAllowedRendererNavigation(targetUrl, currentUrl)) {
      event.preventDefault()
      return
    }
    event.preventDefault()
    if (missionServicesClosed) {
      showTerminalFaultNotice()
      return
    }
    if (cleanExitInProgress || closeInProgress || reloadInProgress) return
    reloadInProgress = true
    void drainWindowForTeardown(
      window, 'renderer_reload', rendererTeardownCoordinator, archiveReviewSessionManager,
    ).then(() => {
      return rendererTeardownCoordinator.ensureUnexpectedRendererLossFenced()
    }).then(async () => {
      if (closeInProgress || quitOwnsTeardown()) {
        reloadInProgress = false
        return
      }
      allowNextUnload = true
      abandonMapImport(runtimeLog)
      const replaced = trackPageReplacement(
        window, window.loadURL(targetUrl), runtimeLog, () => { allowNextUnload = false },
      )
      reloadInProgress = false
      if (await replaced) await rendererTeardownCoordinator.markRendererAvailable()
    }).catch((error) => {
      allowNextUnload = false
      reloadInProgress = false
      reportUnsafeRendererTeardown(error, runtimeLog, { reporter: 'window' })
    })
  })

  window.webContents.on('will-prevent-unload', (event) => {
    if (allowNextUnload) {
      allowNextUnload = false
      event.preventDefault()
      return
    }
    // A native window close also reaches `will-prevent-unload` because the
    // renderer installs a synchronous beforeunload fence. The close handler
    // already owns that drain; starting the reload path here races the
    // acknowledged close and can leave Electron alive without its window.
    if (closeInProgress) return
    if (missionServicesClosed) {
      // A fresh page would look live while the closed store refused its writes.
      showTerminalFaultNotice()
      return
    }
    if (cleanExitInProgress || reloadInProgress) return
    reloadInProgress = true
    void drainWindowForTeardown(
      window, 'renderer_reload', rendererTeardownCoordinator, archiveReviewSessionManager,
    ).then(() => {
      return rendererTeardownCoordinator.ensureUnexpectedRendererLossFenced()
    }).then(() => {
      // A close or quit that began during the drain owns the outcome. A fresh
      // page here would look live over a mission store that is shutting down.
      if (closeInProgress || quitOwnsTeardown()) {
        reloadInProgress = false
        return
      }
      allowNextUnload = true
      abandonMapImport(runtimeLog)
      window.webContents.reload()
      reloadInProgress = false
      // The load reports later, so a reload that throws leaves nothing behind.
      void trackPageReplacement(
        window, waitForPageLoad(window.webContents), runtimeLog, () => { allowNextUnload = false },
      ).then((replaced) => (replaced ? rendererTeardownCoordinator.markRendererAvailable() : undefined))
        .catch((error) => {
          reportUnsafeRendererRestore(error, runtimeLog)
        })
    }).catch((error) => {
      allowNextUnload = false
      reloadInProgress = false
      reportUnsafeRendererTeardown(error, runtimeLog, { reporter: 'window' })
    })
  })
}

/** True once a quit owns teardown, so a close or reload still draining must stand down. */
function quitOwnsTeardown() {
  return cleanExitInProgress || missionServicesClosed
}

/**
 * Owns one issued page load until it settles or is given up on. A page that
 * arrives tracks again. A load that fails leaves the old page, or none, so
 * tracking stays refused and the operator is told. Whoever waits for the load
 * sees that outcome already applied, so a finished load can never undo a newer
 * close [audit B1].
 *
 * @param load resolves false when the page's process has gone, which crash recovery reports
 * @param revokeUnload withdraws permission to unload the page without a drain
 * @returns whether a page that may track has arrived
 */
function trackPageReplacement(window, load, runtimeLog, revokeUnload) {
  const { webContents } = window
  // The fresh page may ask for positions before its load is reported finished.
  abandonedPageLoads.delete(webContents)
  trackingRefusedRenderers.delete(webContents)
  const replacement = { settled: null, revokeUnload }
  const isCurrent = () => pageReplacements.get(webContents) === replacement
  const finish = () => {
    pageReplacements.delete(webContents)
    revokeUnload()
  }
  replacement.settled = Promise.resolve(load).then((arrived) => {
    // Given up on: whoever stopped waiting owns the outcome.
    if (!isCurrent()) return false
    finish()
    if (arrived === false) {
      refuseReplacedPage(webContents)
      return false
    }
    if (arrivedTooLate(webContents)) return false
    trackingStoppedRenderers.delete(webContents)
    return true
  }, (error) => {
    if (!isCurrent()) return false
    finish()
    refuseReplacedPage(webContents)
    reportUnsafeRendererTeardown(
      Object.assign(new Error('The map window could not be reloaded.', { cause: error }), { code: PAGE_LOAD_FAILED_CODE }),
      runtimeLog,
      { reporter: 'window' },
    )
    return false
  })
  pageReplacements.set(webContents, replacement)
  return replacement.settled
}

/** Refuses tracking to whatever page is left, or still arrives, after a load failed or was given up on. */
function refuseReplacedPage(webContents) {
  abandonedPageLoads.add(webContents)
  trackingStoppedRenderers.add(webContents)
  trackingRefusedRenderers.add(webContents)
}

/**
 * Waits for a reload already issued, which reports only through events.
 * Resolves true once the page has loaded and false when its process has gone.
 */
function waitForPageLoad(webContents) {
  return new Promise((resolve, reject) => {
    const listeners = {
      'did-finish-load': () => settle(() => resolve(true)),
      'did-fail-load': (_event, code, description, _url, isMainFrame) => {
        if (isMainFrame === false) return
        const fail = () => settle(() => reject(new Error(`Page load failed: ${description} (${code})`)))
        if (code !== LOAD_ABORTED) {
          fail()
          return
        }
        // Reloading again replaces the load under way: wait for the newer one.
        setImmediate(() => {
          if (webContents.isDestroyed() || webContents.isLoadingMainFrame?.() !== true) fail()
        })
      },
      'render-process-gone': (_event, details) => {
        if (isRendererFaultReason(details?.reason)) settle(() => resolve(false))
      },
      destroyed: () => settle(() => resolve(false)),
    }
    /** Ends the wait once, leaving no listener behind. */
    const settle = (finish) => {
      for (const [event, listener] of Object.entries(listeners)) webContents.removeListener(event, listener)
      finish()
    }
    for (const [event, listener] of Object.entries(listeners)) webContents.on(event, listener)
  })
}

/**
 * Lets an issued page load finish before a window is drained, so the drain
 * reaches the new page and not the old one it is about to replace. A load that
 * takes too long is stopped and, if it still arrives, never tracks [audit B1].
 */
async function awaitPageReplacement(webContents) {
  const replacement = pageReplacements.get(webContents)
  if (replacement === undefined) return
  let timer
  const settled = await Promise.race([
    replacement.settled.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), PAGE_REPLACEMENT_WAIT_MS) }),
  ])
  clearTimeout(timer)
  if (settled || pageReplacements.get(webContents) !== replacement) return
  pageReplacements.delete(webContents)
  replacement.revokeUnload()
  refuseReplacedPage(webContents)
  try {
    webContents.stop()
  } catch {
    // The page is refused tracking whether or not its load could be stopped.
  }
}

/**
 * Keeps the current window alive and tells the operator when fail-closed
 * teardown fails, always saying whether tracking has stopped [audit B1].
 *
 * Only a quit's own failure holds the session for another quit. A close or
 * reload that fails after a quit took over is shown at once without blocking,
 * because the quit may be waiting for a backup that needs the main event loop
 * and may never finish.
 *
 * @param reporter `quit`, `crash`, or `window` for a close or reload, which a
 *   quit can take over
 */
function reportUnsafeRendererTeardown(error, runtimeLog, { reporter }) {
  const windows = applicationWindows()
  // A window that crashed while anything here waited took its tracking with it.
  const windowLost = reporter === 'crash' || windows.length === 0
  const trackingStopped = windowLost || missionServicesClosed
    || windows.some((window) => trackingStoppedRenderers.has(window.webContents))
  const quitFailedAfterClosing = reporter === 'quit' && missionServicesClosed
  const leftToQuit = reporter === 'window' && cleanExitInProgress
  const code = typeof error?.code === 'string' ? error.code : ''
  // These come after the decrypted copy was swept: only the record is missing.
  const archiveRecordFailed = code.startsWith('ARCHIVE_REGISTRY_')
    || code === 'ARCHIVE_REVIEW_CLOSE_AUDIT_FAILED'
    || code === 'ARCHIVE_REVIEW_MUTATION_AUDIT_FAILED'
  const archiveReviewPlaintextMayRemain = !archiveRecordFailed
    && !(error instanceof AggregateError)
    && code.startsWith('ARCHIVE_REVIEW_')
  const pageLoadFailed = code === PAGE_LOAD_FAILED_CODE
  const storeShutdownFailed = quitFailedAfterClosing && code !== EVIDENCE_LOSS_UNRECORDED_CODE
  void runtimeLog?.append({
    level: 'error',
    event: 'renderer_teardown_blocked',
    fields: {
      failureClass: archiveReviewPlaintextMayRemain
        ? 'archive_review_plaintext_cleanup_blocked'
        : archiveRecordFailed
          ? 'archive_record_failed'
        : pageLoadFailed
          ? 'map_window_load_failed'
        : storeShutdownFailed
          ? 'mission_store_shutdown_failed'
        : error instanceof Error
          ? 'evidence_loss_marker_unavailable'
          : 'unknown_teardown_failure',
      trackingStopped,
      ...(leftToQuit ? { leftToQuit } : {}),
    },
  })
  // A crashed window cannot be closed again; its recovery says what comes next.
  const lead = !trackingStopped
    ? TRACKING_UNAFFECTED_MESSAGE
    : windowLost ? TRACKING_STOPPED_MESSAGE : `${TRACKING_STOPPED_MESSAGE} ${CLOSE_AGAIN_ADVICE}`
  const cause = archiveReviewPlaintextMayRemain
    ? 'Archive Review plaintext cleanup did not complete. A permission-restricted decrypted archive-review working copy may remain app-addressable.'
    : archiveRecordFailed
      ? 'An archive record could not be checked or saved.'
      : pageLoadFailed
      ? 'The map window could not be reloaded.'
      : storeShutdownFailed
        ? 'Mission storage did not shut down cleanly.'
        : 'Pending tracking evidence could not be drained or marked safely.'
  if (leftToQuit) {
    showNonBlockingWarning({
      title: 'SAR Tracker found a problem while closing',
      message: `${trackingStopped ? TRACKING_STOPPED_MESSAGE : 'Tracking stops as SAR Tracker closes.'} ${cause} SAR Tracker is still closing. If you have to restart the computer or force it closed before it finishes, preserve the profile and contact support about this problem.`,
    })
    return
  }
  const held = pageLoadFailed
    // A close waiting for this load may still finish, so do not say the app stays open.
    ? 'If SAR Tracker will not close, preserve the profile and contact support before forcing it closed.'
    : trackingStopped && !windowLost
    ? 'SAR Tracker has kept the current process open. If it still will not close, preserve the profile and contact support before forcing it closed.'
    : 'SAR Tracker has kept the current process open. Preserve the profile and contact support before forcing it closed.'
  const notice = {
    title: 'SAR Tracker could not close safely',
    message: `${lead} ${cause} ${held}`,
  }
  // Closed services cannot be reopened, so hold the session but let the
  // operator retry the quit; no window, reload or restart may reuse it.
  if (quitFailedAfterClosing) terminalFaultState.holdForFailedShutdown(notice)
  if (trackingStopped) {
    // A page that never received the drain request would still say Tracking OK.
    for (const window of windows) {
      if (trackingStoppedRenderers.has(window.webContents)) announceTrackingStopped(window.webContents)
    }
  }
  try {
    dialog.showErrorBox(notice.title, notice.message)
  } catch {
    // The runtime log above retains the blocking failure in headless contexts.
  }
}

/** Keeps a replacement renderer closed until prior mission evidence is fenced. */
function reportUnsafeRendererRestore(error, runtimeLog) {
  void runtimeLog?.append({
    level: 'error',
    event: 'renderer_restore_blocked',
    fields: {
      failureClass: error instanceof Error
        ? 'evidence_loss_marker_unavailable'
        : 'unknown_restore_failure',
    },
  })
  try {
    dialog.showErrorBox(
      'SAR Tracker could not restore safely',
      'Evidence from the failed renderer could not be durably fenced. SAR Tracker kept the replacement window closed. Preserve the profile and contact support before forcing the app closed.',
    )
  } catch {
    // The runtime log above retains the blocking failure in headless contexts.
  }
}

/** Keeps a fatally damaged runtime open when mission evidence cannot be fenced. */
function reportUnsafeFatalRestart(error, runtimeLog) {
  terminalFaultState.withholdRelaunch(FATAL_RESTART_BLOCKED_NOTICE)
  void runtimeLog?.append({
    level: 'error',
    event: 'fatal_restart_blocked',
    fields: {
      failureClass: error instanceof Error
        ? 'evidence_loss_marker_unavailable'
        : 'unknown_fatal_restart_failure',
    },
  })
  showTerminalFaultNotice()
}

/** Keeps the current process open when the isolated diagnostic writer is still live. */
function reportFatalEvidenceWriterStopFailure() {
  terminalFaultState.holdForUnreapedWriter(FATAL_WRITER_UNREAPED_NOTICE)
  showTerminalFaultNotice()
}

/** Keeps the single-instance lock when a startup evidence writer cannot be reaped. */
function reportStartupEvidenceWriterStopFailure() {
  terminalFaultState.holdForUnreapedWriter(STARTUP_WRITER_UNREAPED_NOTICE)
  showTerminalFaultNotice()
}

/** Keeps the single-instance lock when the evidence writer cannot be stopped at quit. */
function reportQuitEvidenceWriterStopFailure(runtimeLog) {
  terminalFaultState.holdForUnreapedWriter(QUIT_WRITER_UNREAPED_NOTICE)
  void runtimeLog?.append({
    level: 'error',
    event: 'evidence_writer_stop_blocked',
    fields: { phase: 'app_quit' },
  })
  showTerminalFaultNotice()
}

/** Warns the operator while a quit runs: the backup it may wait for needs the main event loop. */
function showNonBlockingWarning({ title, message }) {
  void Promise.resolve()
    .then(() => dialog.showMessageBox({ type: 'warning', title, message, buttons: ['OK'] }))
    .catch(() => undefined)
}

/** Shows the current terminal-fault hold notice to the operator, if any. */
function showTerminalFaultNotice() {
  const notice = terminalFaultState.notice
  if (notice === null) return
  if (terminalFaultState.phase === 'shutdown-refused') {
    showNonBlockingWarning(notice)
    return
  }
  try {
    dialog.showErrorBox(notice.title, notice.message)
  } catch {
    // The process stays open even when a native dialog is unavailable.
  }
}

function isAllowedRendererNavigation(targetUrl, currentUrl) {
  try {
    const target = new URL(targetUrl)
    if (target.protocol === 'file:') {
      return isPackagedRendererFile(target)
    }
    if (typeof currentUrl === 'string' && currentUrl.trim() !== '') {
      return target.origin === new URL(currentUrl).origin
    }
  } catch {
    return false
  }
  return false
}

/**
 * Brings the existing operational window forward when the user launches the app again.
 */
function focusExistingWindow() {
  const [existingWindow] = applicationWindows()
  if (existingWindow === undefined) {
    return
  }

  if (typeof existingWindow.isMinimized === 'function' && existingWindow.isMinimized()) {
    existingWindow.restore()
  }
  existingWindow.focus()
}

/** The offline reader is never a mission renderer or a recipient of map data. */
function applicationWindows() {
  return BrowserWindow.getAllWindows().filter((window) => !isManualWindow(window))
}

/**
 * Keeps the old S8a validation harness opt-in without making it the normal
 * runtime path for the full Electron app.
 */
function withOptionalValidationQuery(rawUrl) {
  const url = new URL(rawUrl)
  addValidationQueryIfRequested(url)
  return url.toString()
}

function addValidationQueryIfRequested(url) {
  if (process.env.SARTRACKER_ELECTRON_VALIDATION_HARNESS === '1') {
    url.searchParams.set('missionHarness', '1')
  }
}

/**
 * Installs crash and unhandled-error capture for the main process.
 *
 * Native minidumps are written by Electron's crashReporter to `userData/crashes/`;
 * JavaScript-level faults (uncaught exceptions, unhandled rejections) are recorded as
 * structured entries so an operator can export them without crash-file archaeology.
 */
function installCrashCapture(crashLog, runtimeLog) {
  try {
    crashReporter.start({
      productName: 'SAR Tracker',
      companyName: 'Kerry Mountain Rescue',
      submitURL: '',
      uploadToServer: false,
      compress: true,
    })
  } catch {
    // crashReporter is unavailable in some headless/test contexts; structured
    // JS-level capture below still works regardless.
  }

  process.on('uncaughtException', (error) => {
    void handleFatalMainProcessError({
      kind: 'uncaughtException',
      error,
      crashLog,
      runtimeLog,
    })
  })

  process.on('unhandledRejection', (reason) => {
    void handleFatalMainProcessError({
      kind: 'unhandledRejection',
      error: reason,
      crashLog,
      runtimeLog,
    })
  })
}

const followOnCrashWrites = new Set()

async function handleFatalMainProcessError(input) {
  const summary =
    input.error instanceof Error
      ? `${input.error.name}: ${input.error.message}`
      : input.kind === 'unhandledRejection'
        ? `Unhandled rejection: ${String(input.error)}`
        : 'Uncaught exception'
  const detail = input.error instanceof Error && typeof input.error.stack === 'string'
    ? input.error.stack
    : undefined
  if (!terminalFaultState.beginFatalResponse()) {
    // An earlier fault response already owns exit, relaunch, or the lock hold.
    // Keep best-effort evidence of this fault without making a second decision.
    recordFollowOnFatal(input, summary, detail)
    return
  }
  diagnosticNotice?.abort()
  const crashWrite = Promise.resolve().then(() =>
    (input.crashLog.recordDurably ?? input.crashLog.record)({
      kind: input.kind,
      summary,
      detail,
    }))
  // Observed separately so a stalled runtime-log append cannot hide a crash
  // record that did become durable.
  let crashWriteStatus = 'pending'
  void crashWrite.then(
    () => { crashWriteStatus = 'fulfilled' },
    () => { crashWriteStatus = 'rejected' },
  )
  const evidenceWrites = Promise.allSettled([
    crashWrite,
    Promise.resolve().then(() => input.runtimeLog.append({
      level: 'error',
      event: input.kind === 'uncaughtException' ? 'uncaught_exception' : 'unhandled_rejection',
      fields: { name: input.error instanceof Error ? input.error.name : 'Error' },
    })),
  ]).then(async results => {
    // Include overlapping crash records in the same bounded wait. A second
    // fault never starts a new exit decision or extends the first deadline.
    while (followOnCrashWrites.size) await Promise.allSettled([...followOnCrashWrites])
    return results
  })
  const rendererTeardownCoordinator =
    electronRuntimeContext.rendererTeardownCoordinator
  const rendererFenceWait = rendererTeardownCoordinator === null
    ? Promise.resolve({ completed: true, value: [] })
    : waitForEvidenceWrites(Promise.allSettled([
      Promise.resolve().then(() => rendererTeardownCoordinator.markRendererUnavailable()),
    ]))
  const [evidenceWriteResult, rendererFenceResult] = await Promise.all([
    waitForEvidenceWrites(evidenceWrites),
    rendererFenceWait,
  ])
  let evidenceWriterStopped = true
  // During recovery a mandatory write rejects immediately, even while a helper
  // still owns the profile. Confirm its exit before allowing another process.
  if (!evidenceWriteResult.completed || electronRuntimeContext.startupEvidenceService?.interrupted) {
    if (electronRuntimeContext.startupEvidenceService !== null
      && electronRuntimeContext.startupEvidenceService !== undefined) {
      try {
        await electronRuntimeContext.startupEvidenceService.terminate()
      } catch {
        evidenceWriterStopped = false
      }
    }
  }
  const evidenceWasSaved = crashWriteStatus === 'fulfilled'

  if (!evidenceWriterStopped) {
    reportFatalEvidenceWriterStopFailure()
    return
  }
  if (!rendererFenceResult.completed) {
    reportUnsafeFatalRestart(
      new Error('Renderer evidence fence did not complete within the fatal response deadline.'),
      input.runtimeLog,
    )
    return
  }
  const [rendererFence] = rendererFenceResult.value
  if (rendererFence?.status === 'rejected') {
    reportUnsafeFatalRestart(rendererFence.reason, input.runtimeLog)
    return
  }

  try {
    dialog.showErrorBox(
      'SAR Tracker runtime fault',
      evidenceWasSaved
        ? 'SAR Tracker hit a fatal runtime fault. Crash evidence was saved and the app will relaunch so operators get a clean runtime. If it has not reopened within a minute, start SAR Tracker again.'
        : 'SAR Tracker hit a fatal runtime fault. Crash evidence could not be confirmed, so the fault details may not have been saved. The app will relaunch so operators get a clean runtime. If it has not reopened within a minute, start SAR Tracker again.',
    )
  } catch {
    // showErrorBox is unavailable in some headless/test contexts.
  }

  terminalFaultState.markRelaunching()
  if (typeof app.relaunch === 'function') {
    // An AppImage must relaunch the .AppImage file, not its vanishing mount [M-46].
    const relaunch = requestRelaunch(app)
    // Bounded, so a stalled log cannot hold the faulted process open; written
    // before exit so the decision is not lost with the process [DON-359].
    if (evidenceWriteResult.completed) {
      await waitForEvidenceWrites(Promise.allSettled([
        Promise.resolve().then(() => input.runtimeLog.append({
          level: 'info',
          event: 'fatal_relaunch_requested',
          fields: { execPath: relaunch.execPath },
        })),
      ]))
    }
  }
  if (typeof app.exit === 'function') {
    await electronRuntimeContext.reporting?.beforeExit()
    app.exit(1)
    return
  }
  app.quit()
}

/** Records a fault raised while another terminal fault response owns the process. */
function recordFollowOnFatal(input, summary, detail) {
  const write = Promise.resolve()
    .then(() => input.crashLog.record({ kind: input.kind, summary, detail }))
    .catch(() => undefined)
  followOnCrashWrites.add(write)
  void write.then(() => followOnCrashWrites.delete(write))
  void Promise.resolve()
    .then(() => input.runtimeLog.append({
      level: 'error',
      event: 'fatal_during_fault_response',
      fields: {
        name: input.error instanceof Error ? input.error.name : 'Error',
        phase: terminalFaultState.phase,
      },
    }))
    .catch(() => undefined)
}

/**
 * Blocks renderer HTTP/S egress for packaged official-map offline validation.
 */
function installValidationNetworkBlock() {
  if (process.env.SARTRACKER_ELECTRON_BLOCK_NETWORK !== '1') {
    return
  }

  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => {
      callback({ cancel: true })
    },
  )
}

/**
 * Handles Traccar HTTP requests from the renderer without exposing Node.
 */
function createTraccarHttpRequestHandler(settingsStore, requests, noteReply) {
  return async function handleTraccarHttpRequest(event, input) {
    validateIpcSender(event)
    assertTrackingNotStopped(event.sender)
    const request = normalizeTraccarRequest(input)
    const controller = new AbortController()
    const release = requests.register(event.sender, input.requestId, controller)
    let timedOut = false
    let timeout
    try {
      await assertConfiguredTraccarOrigin(settingsStore, request.url)
      controller.signal.throwIfAborted()
      if (request.timeoutMs !== null) {
        timeout = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, request.timeoutMs)
      }
      const response = await fetchFromSameServer(fetch, request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
      })
      settingsStore.temporaryLogin.noteReply(request, response.status)
      noteReply?.(request.url, response.status)

      const contentLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > MAX_TRACCAR_PROXY_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('Traccar response is too large.')
      }
      const body = await readTraccarResponseText(response, MAX_TRACCAR_PROXY_RESPONSE_BYTES)
      controller.signal.throwIfAborted()
      assertTrackingNotStopped(event.sender)
      if (response.status === 200) noteReply?.(request.url, 200, body)

      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        body,
      }
    } catch (error) {
      // 0 is no complete answer. The window's own timeout arrives as a cancellation, so that counts too.
      noteReply?.(request.url, 0)
      // DON-338: name the timeout so history catch-up can split a slow window
      // instead of retrying it unchanged; an abort alone does not say why.
      if (timedOut) {
        throw new Error(`Traccar request timed out after ${request.timeoutMs} ms.`)
      }
      throw error
    } finally {
      release()
      if (timeout !== undefined) {
        clearTimeout(timeout)
      }
    }
  }
}

/**
 * Reads a Traccar reply as UTF-8 text, stopping and cancelling the stream as
 * soon as it passes the byte limit, so an unsized reply is never buffered whole.
 */
async function readTraccarResponseText(response, maxBytes) {
  if (response.body === null) {
    return ''
  }
  const reader = response.body.getReader()
  const chunks = []
  let totalBytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    totalBytes += value.byteLength
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new Error('Traccar response is too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)))
    .toString('utf8')
}

async function assertConfiguredTraccarOrigin(settingsStore, requestUrl) {
  const settings = await settingsStore.loadAppSettings()
  if (settings.dataSource.providerType !== 'traccar_http') {
    throw new Error('Traccar proxy request blocked because no configured Traccar provider is available.')
  }
  const expected = new URL(settings.dataSource.baseUrl)
  const actual = new URL(requestUrl)
  if (actual.origin !== expected.origin) {
    throw new Error('Traccar proxy request blocked because it does not match the configured Traccar provider.')
  }
}

/**
 * Registers the narrow Electron IPC surface used by the renderer.
 */
function registerIpcHandlers(
  settingsStore,
  loadRuntimeBootstrapSettings,
  runtimeFiles,
  missionStore,
  fileSystem,
  officialMapProxy,
  crashLog,
  runtimeLog,
  archiveReviewSessionManager,
  previousSessionEndedUncleanly,
  settingsAccess,
) {
  /** Refuses a protected change while locked, and notes one that was allowed. */
  const authorizeChange = async (sender, event) => {
    const access = await settingsAccess.assertAllowed(sender)
    if (access === 'unlocked') appendRuntimeEvent(runtimeLog, { level: 'info', event, fields: {} })
  }
  const requests = createTraccarRequests()
  ipcMain.handle(TRACCAR_REQUEST_CHANNEL, createTraccarHttpRequestHandler(settingsStore, requests,
    (...reply) => electronRuntimeContext.adminAuthority?.noteTrackingReply(...reply)))
  ipcMain.handle(TRACCAR_CANCEL_CHANNEL, async (event, id) => {
    validateIpcSender(event)
    return requests.cancel(event.sender, id)
  })
  registerWhat3words({ ipcMain, validateIpcSender, userDataPath: app.getPath('userData'), safeStorage, authorizeChange })
  ipcMain.handle(LOAD_SETTINGS_ACCESS_CHANNEL, (event) => {
    validateIpcSender(event)
    return settingsAccess.status(event.sender)
  })
  missionIpcMain.handle(SETTINGS_ACCESS_CHANNEL, (event, input) => {
    validateIpcSender(event)
    return settingsAccess.request(event.sender, input)
  })
  missionIpcMain.handle(ADMIN_ACCESS_CHANNEL, (event, input) => {
    validateIpcSender(event)
    return electronRuntimeContext.adminAuthority.request(event.sender, input)
  })
  const loginWindows = new WeakSet()
  ipcMain.handle(LOAD_TEMPORARY_LOGIN_CHANNEL, async (event) => {
    validateIpcSender(event)
    return { code: await settingsStore.temporaryLogin.status() }
  })
  // Needs no passphrase: it cannot change the server, the account or anything saved.
  missionIpcMain.handle(TEMPORARY_LOGIN_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    if (!loginWindows.has(event.sender)) {
      loginWindows.add(event.sender)
      event.sender.once('destroyed', settingsStore.temporaryLogin.drop)
    }
    const reply = await settingsStore.temporaryLogin.use(input?.password)
    if (reply.code === 'active') {
      await electronRuntimeContext.adminAuthority?.noteSettingsSaved()
      appendRuntimeEvent(runtimeLog, { level: 'warn', event: 'temporary_tracking_login_started', fields: {} })
    }
    return reply
  })
  missionIpcMain.handle(SAVE_ORDINARY_SETTINGS_CHANNEL, (event, input) => {
    validateIpcSender(event)
    return settingsStore.saveOrdinarySettings(input)
  })
  ipcMain.handle(LOAD_SETTINGS_CHANNEL, (event) => {
    validateIpcSender(event)
    return settingsStore.loadAppSettings()
  })
  missionIpcMain.handle(SAVE_SETTINGS_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    await settingsAccess.assertAllowed(event.sender)
    const saved = await settingsStore.saveAppSettings(input, {
      authorizeChange: () => settingsAccess.assertAllowed(event.sender),
      getActiveMission: () => missionStore.getActiveMission(),
      withOfficialMapMutation: (operation) => officialMapProxy.withPackageMutation(operation),
    })
    await electronRuntimeContext.adminAuthority?.noteSettingsSaved()
    if (saved?.mapNotice) {
      void Promise.resolve()
        .then(() => dialog.showMessageBox({ type: 'warning', title: 'Offline map', message: saved.mapNotice, buttons: ['OK'] }))
        .catch(() => console.warn(saved.mapNotice))
    }
    return saved
  })
  ipcMain.handle(TEST_TRACKING_CONNECTION_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    const { state } = await settingsAccess.status(event.sender)
    return settingsStore.testTrackingConnection(input, { savedOnly: state !== 'unconfigured' && state !== 'unlocked' })
  })
  ipcMain.handle(LOAD_RUNTIME_BOOTSTRAP_CHANNEL, (event, forceConnect) => {
    validateIpcSender(event)
    return loadRuntimeBootstrapSettings(Boolean(forceConnect))
  })
  ipcMain.handle(READ_TRACKING_CACHE_CHANNEL, (event) => {
    validateIpcSender(event)
    return runtimeFiles.readTrackingCache()
  })
  ipcMain.handle(WRITE_TRACKING_CACHE_CHANNEL, (event, contents) => {
    validateIpcSender(event)
    if (typeof contents !== 'string') {
      throw new Error('Tracking cache contents must be a string.')
    }
    return runtimeFiles.writeTrackingCache(contents)
  })
  ipcMain.handle(EXPORT_DIAGNOSTICS_REPORT_CHANNEL, (event, input) => {
    validateIpcSender(event)
    if (typeof input !== 'object' || input === null) {
      throw new Error('Diagnostics export payload is invalid.')
    }
    return runtimeFiles.exportDiagnosticsReport(input)
  })
  ipcMain.handle(EXPORT_SUPPORT_BUNDLE_CHANNEL, (event, input) => {
    validateIpcSender(event)
    if (typeof input !== 'object' || input === null) {
      throw new Error('Support bundle export payload is invalid.')
    }
    return runtimeFiles.exportSupportBundle(input)
  })
  ipcMain.handle(READ_CRASH_RECOVERY_STATE_CHANNEL, async (event) => {
    validateIpcSender(event)
    // Answer for the previous session, captured before this session wrote its
    // own start marker; re-reading now would report every running session
    // as a crash, including after a clean quit [DON-284].
    const recentCrashes = await crashLog.readRecent(1)
    return {
      uncleanShutdown: previousSessionEndedUncleanly === true,
      lastCrash: recentCrashes[recentCrashes.length - 1] ?? null,
    }
  })
  ipcMain.handle(RECORD_DIAGNOSTIC_EVENT_CHANNEL, (event, input) => {
    validateIpcSender(event)
    if (typeof input !== 'object' || input === null) {
      throw new Error('Diagnostic event payload is invalid.')
    }
    return runtimeLog.append({
      level: input.level === 'error' || input.level === 'warn' ? input.level : 'info',
      event: `renderer_${typeof input.event === 'string' ? input.event : 'diagnostic_event'}`,
      fields: {
        ...(typeof input.fields === 'object' && input.fields !== null ? input.fields : {}),
        category: typeof input.category === 'string' ? input.category : 'runtime',
        rendererTimestamp: typeof input.ts === 'string' ? input.ts : null,
      },
    })
  })
  ipcMain.handle(CHOOSE_GPX_FILE_PATHS_CHANNEL, (event) => {
    validateIpcSender(event)
    return fileSystem.chooseGpxFilePaths()
  })
  ipcMain.handle(CHOOSE_GPX_DIRECTORY_PATH_CHANNEL, (event) => {
    validateIpcSender(event)
    return fileSystem.chooseGpxDirectoryPath()
  })
  ipcMain.handle(CHOOSE_OFFICIAL_MAP_SOURCE_FILE_PATH_CHANNEL, (event) => {
    validateIpcSender(event)
    return fileSystem.chooseOfficialMapSourceFilePath()
  })
  ipcMain.handle(CHOOSE_OFFICIAL_MAP_PACKAGE_PATH_CHANNEL, (event) => {
    validateIpcSender(event)
    return fileSystem.chooseOfficialMapPackagePath()
  })
  missionIpcMain.handle(IMPORT_OFFICIAL_MAP_PACKAGE_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    if (typeof input !== 'object' || input === null) {
      throw new Error('Official map package import payload is invalid.')
    }
    await authorizeChange(event.sender, input.preview === true ? 'protected_map_preview' : 'protected_map_import')
    // The active reader only needs fencing when Save publishes the new file.
    return fileSystem.importOfficialMapPackage(input, (progress) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send(MAP_IMPORT_PROGRESS, progress)
          return
        }
      } catch {
        // The requesting renderer disappeared between the check and send.
      }
      void settingsStore.mapInstaller.cancel()
    }).catch(error => {
      const { mapFailure } = require('./desktop-reporting.cjs')
      appendRuntimeEvent(runtimeLog, mapFailure(error, input.preview === true))
      throw error
    })
  })
  ipcMain.handle(CANCEL_MAP_IMPORT, (event) => {
    validateIpcSender(event)
    return settingsStore.mapInstaller.cancel()
  })
  ipcMain.handle(DISCARD_MAP_IMPORT, (event, packagePath) => {
    validateIpcSender(event)
    return settingsStore.mapInstaller.discard(packagePath)
  })
  ipcMain.handle(LIST_GPX_DIRECTORY_PATHS_CHANNEL, (event, directoryPath) => {
    validateIpcSender(event)
    return fileSystem.listGpxDirectoryPaths(directoryPath)
  })
  ipcMain.handle(LIST_WATCHED_GPX_DIRECTORY_PATHS_CHANNEL, (event, directoryPath) => {
    validateIpcSender(event)
    return fileSystem.listWatchedGpxDirectoryPaths(directoryPath)
  })
  missionIpcMain.handle(INGEST_MARKER_ATTACHMENT_CHANNEL, (event, input) => {
    validateIpcSender(event)
    if (typeof input !== 'object' || input === null) {
      throw new Error('Attachment ingest payload is invalid.')
    }
    return fileSystem.ingestMarkerAttachment(input, missionStore)
  })
  ipcMain.handle(READ_GPU_RENDERING_STATE_CHANNEL, (event) => {
    validateIpcSender(event)
    return gpuRenderingPreference
  })
  ipcMain.handle(RESTART_WITH_SOFTWARE_RENDERING_CHANNEL, async (event) => {
    validateIpcSender(event)
    await runtimeLog.append({
      level: 'warn',
      event: 'gpu_software_rendering_chosen',
      fields: { previouslyEnabled: gpuRenderingPreference.softwareRendering },
    })
    relaunchWithSoftwareRendering(app, app.getPath('userData'), new Date().toISOString())
  })
  ipcMain.handle(OPEN_EXTERNAL_PATH_CHANNEL, (event, inputPath) => {
    validateIpcSender(event)
    return fileSystem.openExternalPath(inputPath)
  })
  ipcMain.handle(OPEN_EXTERNAL_URL_CHANNEL, async (event, inputUrl) => {
    validateIpcSender(event)
    try {
      const settings = await settingsStore.loadAppSettings()
      const allowedUrl = resolveAllowedWeatherUrl(inputUrl, settings.weather?.links ?? [])
      await shell.openExternal(allowedUrl)
    } catch (error) {
      await runtimeLog.append({
        level: 'warn',
        event: 'external_url_open_failed',
        fields: { reason: error instanceof Error ? error.message : String(error) },
      })
      throw error
    }
  })
  ipcMain.handle(FETCH_OFFICIAL_MAP_TILE_CHANNEL, (event, inputUrl) => {
    validateIpcSender(event)
    if (typeof inputUrl !== 'string') {
      throw new Error('Official map tile URL must be a string.')
    }
    return officialMapProxy.fetchOfficialMapTile(inputUrl)
  })
  ipcMain.handle(CHECK_OFFICIAL_MAP_VIEW_CHANNEL, (event, input) => {
    validateIpcSender(event)
    return officialMapProxy.checkOfficialMapView(input)
  })
  registerMissionStoreHandlers(missionStore, fileSystem, archiveReviewSessionManager)
  registerArchiveReviewIpcHandlers({
    ipcMain: missionIpcMain,
    channels: ARCHIVE_REVIEW_CHANNELS,
    sessionManager: archiveReviewSessionManager,
    validateIpcSender,
  })
  registerLayerCatalogStoreHandlers(missionStore)
}

// Requests that change nothing, or only stop work already started. Everything
// else is refused once shutdown starts, so a new channel is refused by default.
const READ_ONLY_CHANNEL = /:(?:info|(?:get|list|load|read|count|latest|cancel|start-breadcrumb-query|finish-breadcrumb-query)(?:-[a-z-]+)?|close)$/u

// Starting or resuming a mission records that its search is being tracked.
const NEEDS_TRACKING_CHANNELS = new Set([
  MISSION_STORE_CHANNELS.createMission,
  MISSION_STORE_CHANNELS.resumeMission,
  MISSION_STORE_CHANNELS.resumeRecoveredMission,
])

// Every mission-store request can reach a closed search; only the ones listed
// in closed-edit-description.cjs can be approved.
const CLOSED_EDIT_METHODS = new Map([
  ...Object.entries(MISSION_STORE_CHANNELS),
  ...Object.entries(LAYER_CATALOG_STORE_CHANNELS),
  ['ingestMarkerAttachment', INGEST_MARKER_ATTACHMENT_CHANNEL],
].map(([method, channel]) => [channel, method]))

const CLOSING_REFUSAL = 'Not saved: SAR Tracker is closing and cannot record changes. Close SAR Tracker, then start it again.'

/**
 * Registers handlers that refuse changes once a quit has closed the mission
 * store's writer. Direct writes would otherwise still commit, without their
 * backup, while queued ones failed [audit B1]. An open Archive Review can still
 * be closed, and its refused changes still reach the review manager's audit:
 * those are the records a retried quit has to write before it can finish.
 */
const missionIpcMain = {
  handle(channel, handler) {
    ipcMain.handle(channel, READ_ONLY_CHANNEL.test(channel) ? handler : (event, ...args) => {
      if (missionServicesClosed) {
        validateIpcSender(event)
        throw new Error(CLOSING_REFUSAL)
      }
      if (NEEDS_TRACKING_CHANNELS.has(channel)) {
        validateIpcSender(event)
        assertTrackingNotStopped(event.sender)
      }
      const method = CLOSED_EDIT_METHODS.get(channel)
      const { adminAuthority } = electronRuntimeContext
      if (method === undefined || adminAuthority === undefined) return handler(event, ...args)
      validateIpcSender(event)
      return adminAuthority.run(event.sender, method, args, () => handler(event, ...args))
    })
  },
  on: (channel, listener) => ipcMain.on(channel, listener),
}

/**
 * Registers named mission-store methods without exposing raw IPC to the renderer.
 */
function registerMissionStoreHandlers(missionStore, fileSystem, archiveReviewSessionManager) {
  registerMissionArchiveIpcHandlers({
    ipcMain: missionIpcMain,
    channels: MISSION_STORE_CHANNELS,
    missionStore,
    archiveReviewSessionManager,
    validateIpcSender,
  })
  registerBreadcrumbQueryIpcHandlers({
    ipcMain: missionIpcMain,
    startChannel: MISSION_STORE_CHANNELS.startBreadcrumbQuery,
    readChannel: MISSION_STORE_CHANNELS.readBreadcrumbQueryFrame,
    finishChannel: MISSION_STORE_CHANNELS.finishBreadcrumbQuery,
    cancelChannel: MISSION_STORE_CHANNELS.cancelBreadcrumbQuery,
    missionStore,
    validateIpcSender,
  })
  registerExactBreadcrumbDotQueryIpcHandlers({
    ipcMain: missionIpcMain,
    listChannel: MISSION_STORE_CHANNELS.listExactBreadcrumbDotPage,
    cancelChannel: MISSION_STORE_CHANNELS.cancelExactBreadcrumbDotQuery,
    missionStore,
    validateIpcSender,
  })
  registerMissionReviewReadQueryIpcHandlers({
    ipcMain: missionIpcMain,
    readChannel: MISSION_STORE_CHANNELS.readMissionReview,
    cancelChannel: MISSION_STORE_CHANNELS.cancelMissionReviewRead,
    missionStore,
    validateIpcSender,
  })
  registerMissionReplayQueryIpcHandlers({
    ipcMain: missionIpcMain,
    readChannels: {
      state: MISSION_STORE_CHANNELS.readMissionReplay,
      trackChunk: MISSION_STORE_CHANNELS.readMissionReplayTrackChunk,
      objectChunk: MISSION_STORE_CHANNELS.readMissionReplayObjectChunk,
      filterPage: MISSION_STORE_CHANNELS.readMissionReplayFilterPage,
      mapFinish: MISSION_STORE_CHANNELS.finishMissionReplayMapLoad,
    },
    cancelChannel: MISSION_STORE_CHANNELS.cancelMissionReplay,
    missionStore,
    validateIpcSender,
  })
  registerOutingFixSummaryIpcHandlers({
    ipcMain: missionIpcMain,
    readChannel: MISSION_STORE_CHANNELS.readOutingFixSummary,
    cancelChannel: MISSION_STORE_CHANNELS.cancelOutingFixSummary,
    missionStore,
    validateIpcSender,
  })
  registerCoverageIpcHandlers({
    ipcMain: missionIpcMain,
    readChannels: {
      manifest: MISSION_STORE_CHANNELS.readCoverageManifest,
      chunk: MISSION_STORE_CHANNELS.readCoverageChunk,
      claim: MISSION_STORE_CHANNELS.readCoverageClaim,
      catalog: MISSION_STORE_CHANNELS.syncCoverageTileCatalog,
    },
    activationChannels: {
      activate: MISSION_STORE_CHANNELS.activateCoverageTileCatalog,
      finalize: MISSION_STORE_CHANNELS.finalizeCoverageTileCatalog,
      discard: MISSION_STORE_CHANNELS.discardCoverageTileCatalog,
    },
    tileChannels: {
      read: MISSION_STORE_CHANNELS.readCoverageTile,
      cancel: MISSION_STORE_CHANNELS.cancelCoverageTileRead,
    },
    cancelChannel: MISSION_STORE_CHANNELS.cancelCoverageQuery,
    missionStore,
    validateIpcSender,
  })
  registerGpxEvidenceImportHandler({
    ipcMain: missionIpcMain, channel: MISSION_STORE_CHANNELS.importGpxEvidencePaths,
    validateIpcSender, fileSystem, missionStore,
  })
  registerNewDrawingSaveIpcHandler({
    ipcMain: missionIpcMain,
    channel: MISSION_STORE_CHANNELS.createDrawingShown,
    missionStore,
    validateIpcSender,
  })
  missionIpcMain.handle(MISSION_STORE_CHANNELS.createMission, (event, input) => {
    validateIpcSender(event)
    const mission = normalizeMissionCreateForIpc(input)
    electronRuntimeContext.mapInstaller?.interruptGeoTiff()
    return missionStore.createMission(mission)
  })
  const ownedQueryMethods = new Set([
    'startBreadcrumbQuery',
    'readBreadcrumbQueryFrame',
    'finishBreadcrumbQuery',
    'cancelBreadcrumbQuery',
    'listExactBreadcrumbDotPage',
    'cancelExactBreadcrumbDotQuery',
    'readMissionReview',
    'cancelMissionReviewRead',
    'readMissionReplay',
    'readMissionReplayTrackChunk',
    'readMissionReplayObjectChunk',
    'readMissionReplayFilterPage',
    'finishMissionReplayMapLoad',
    'cancelMissionReplay',
    'readOutingFixSummary',
    'cancelOutingFixSummary',
    'readCoverageManifest',
    'readCoverageChunk',
    'readCoverageClaim',
    'syncCoverageTileCatalog',
    'activateCoverageTileCatalog',
    'finalizeCoverageTileCatalog',
    'discardCoverageTileCatalog',
    'cancelCoverageQuery',
    'readCoverageTile',
    'cancelCoverageTileRead',
    'importGpxEvidencePaths',
    'issueMissionArchiveRecoveryCode',
    'listMissionArchives',
    'verifyMissionArchive',
    'getMissionCleanupEligibility',
    'startMissionCleanup',
    'resumeMissionCleanup',
    'cancelMissionArchiveOperation',
    'finalizeMission',
    'unlockFinalizedMission',
    'restoreMissionForCorrection',
    'createMission',
    'createDrawingShown',
  ])
  for (const [methodName, channel] of Object.entries(MISSION_STORE_CHANNELS)) {
    if (ownedQueryMethods.has(methodName)) {
      continue
    }
    missionIpcMain.handle(channel, (event, ...args) => {
      validateIpcSender(event)
      if (methodName === 'resumeMission') electronRuntimeContext.mapInstaller?.interruptGeoTiff()
      return missionStore[methodName](...args)
    })
  }
}

/** Validates the mission name at the main-process IPC boundary before dispatch. */
function normalizeMissionCreateForIpc(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Mission creation input is invalid.')
  }
  const allowedKeys = new Set(['name', 'start_time', 'notes', 'first_day'])
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new Error('Mission creation input contains an unsupported field.')
    }
  }
  const name = input.name
  if (typeof name !== 'string' || name.trim() === ''
    || Buffer.byteLength(name, 'utf8') > MAX_MISSION_NAME_BYTES
    || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error(`Mission name is required and must fit within ${MAX_MISSION_NAME_BYTES} UTF-8 bytes.`)
  }
  const output = { name }
  if (input.first_day !== undefined) {
    if (typeof input.first_day !== 'string' || input.first_day.length > 120 || !input.first_day.trim()) {
      throw new Error('Enter a search day name of up to 120 characters.')
    }
    output.first_day = input.first_day
  }
  if (input.start_time !== undefined) {
    if (typeof input.start_time !== 'string'
      || Buffer.byteLength(input.start_time, 'utf8') > MAX_MISSION_START_TIME_BYTES
      || /[\u0000-\u001f\u007f]/u.test(input.start_time)) {
      throw new Error('Mission start time is invalid.')
    }
    output.start_time = input.start_time
  }
  if (input.notes !== undefined) {
    if (input.notes !== null && (typeof input.notes !== 'string'
      || Buffer.byteLength(input.notes, 'utf8') > MAX_MISSION_NOTES_BYTES
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.notes))) {
      throw new Error('Mission notes are invalid.')
    }
    output.notes = input.notes
  }
  return output
}

/**
 * Registers layer-catalog metadata persistence on the same SQLite store.
 */
function registerLayerCatalogStoreHandlers(missionStore) {
  const methodMap = {
    listMetadata: missionStore.listLayerCatalogMetadata,
    upsertMetadata: missionStore.upsertLayerCatalogMetadata,
    clearMetadata: missionStore.clearLayerCatalogMetadata,
    patchMetadata: missionStore.patchLayerCatalogMetadata,
  }

  for (const [methodName, channel] of Object.entries(LAYER_CATALOG_STORE_CHANNELS)) {
    missionIpcMain.handle(channel, (event, ...args) => {
      validateIpcSender(event)
      return methodMap[methodName](...args)
    })
  }
}

/**
 * Blocks unexpected frames from invoking privileged main-process handlers.
 */
function validateIpcSender(event) {
  const senderUrl = event.senderFrame?.url
  if (typeof senderUrl !== 'string' || senderUrl.trim() === '') {
    throw new Error('Blocked Electron IPC request from an unknown renderer.')
  }

  let url
  try {
    url = new URL(senderUrl)
  } catch {
    throw new Error('Blocked Electron IPC request from an invalid renderer URL.')
  }
  if (url.protocol === 'file:') {
    if (isPackagedRendererFile(url)) {
      return
    }
    throw new Error(`Blocked Electron IPC request from unexpected file renderer: ${url.pathname}`)
  }

  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  if (rendererUrl !== undefined && rendererUrl.trim() !== '') {
    const expected = new URL(rendererUrl)
    if (url.origin === expected.origin) {
      return
    }
  }

  throw new Error(`Blocked Electron IPC request from unexpected renderer: ${url.origin}`)
}

function isPackagedRendererFile(url) {
  try {
    const senderPath = path.resolve(fileURLToPath(url))
    const expectedPath = path.resolve(path.join(__dirname, '..', 'dist', 'index.html'))
    return senderPath === expectedPath
  } catch {
    return false
  }
}

/**
 * Validates the narrow preload request shape before any network call.
 */
function normalizeTraccarRequest(input) {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Invalid Traccar request payload.')
  }

  const url = new URL(readString(input, 'url'))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Traccar request URL must use http or https.')
  }

  return {
    url: url.toString(),
    method: readString(input, 'method').toUpperCase(),
    headers: readStringRecord(input.headers),
    body:
      input.body === null || input.body === undefined
        ? null
        : readString(input, 'body'),
    timeoutMs: normalizeTimeout(input.timeoutMs),
  }
}

function readString(input, key) {
  const value = input[key]
  if (typeof value !== 'string') {
    throw new Error(`Traccar request ${key} must be a string.`)
  }
  return value
}

function readStringRecord(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {}
  }

  const output = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      output[key] = value
    }
  }
  return output
}

function normalizeTimeout(value) {
  if (value === null || value === undefined) {
    return null
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('Traccar request timeout must be a positive number.')
  }

  return value
}

if (ownsSingleInstanceLock) {
  app.whenReady()
    .then(() => {
      const startupWatchdog = createStartupWatchdog({
        timeoutMs: C01_STARTUP_RESPONSE_TIMEOUT_MS,
      })
      if (profileFailure !== null) {
        startupWatchdog.dispose()
        throw profileFailure.error
      }
      return startElectronApp(startupWatchdog)
        .finally(() => startupWatchdog.dispose())
    })
    .catch(handleStartupFailure)
}

/**
 * Records a startup failure, explains the safe recovery boundary, and exits
 * without relaunching into the same persistent fault.
 */
async function handleStartupFailure(error) {
  terminalFaultState.beginStartupFailure()
  diagnosticNotice?.abort()
  const summary =
    error instanceof Error ? `${error.name}: ${error.message}` : 'Unknown startup failure'
  let crashEvidenceWrite = Promise.resolve()
  let runtimeEvidenceWrites = []
  let failureRuntimeLog
  const appIsReady = app.isReady()
  if (appIsReady) {
    const userDataPath = app.getPath('userData')
    const startupEvidenceService = electronRuntimeContext.startupEvidenceService
    const crashLog = startupEvidenceService?.crashLog ??
      electronRuntimeContext.crashLog ?? (
        typeof process.versions.electron === 'string'
          ? undefined
          : createCrashLog({ userDataPath })
      )
    failureRuntimeLog = electronRuntimeContext.runtimeLog ?? startupEvidenceService?.runtimeLog
    if (crashLog !== undefined) {
      crashEvidenceWrite = startBestEffortStartupWrite(() => crashLog.record({
        kind: 'startupFailure',
        summary,
        detail:
          error instanceof Error && typeof error.stack === 'string'
            ? error.stack
            : undefined,
      }))
    }
    if (failureRuntimeLog !== null && failureRuntimeLog !== undefined) {
      runtimeEvidenceWrites = [startBestEffortStartupWrite(() => failureRuntimeLog.append({
        level: 'error',
        event: 'startup_failure',
        fields: startupFailureLogFields(error),
      }))]
    }
  }

  const content = startupFailureOperatorMessage(error)
  if (appIsReady) {
    // An app quit request (for example Cmd+Q) must not bypass the evidence
    // wait: treat it as dismissal of the fault window, or repeat the hold
    // notice once the process is held open.
    app.on('before-quit', (event) => {
      event.preventDefault()
      if (terminalFaultState.notice !== null) {
        showTerminalFaultNotice()
        return
      }
      closeStartupFailureWindows()
    })
  }
  try {
    if (appIsReady) {
      await showStartupFailureWindow({
        BrowserWindow,
        ipcMain,
        message: content,
      })
    } else {
      dialog.showErrorBox('SAR Tracker could not start', content)
    }
  } catch (dialogError) {
    if (appIsReady) {
      startBestEffortStartupWrite(() => failureRuntimeLog.append({
        level: 'error',
        event: 'startup_failure_window_failed',
        fields: { name: dialogError instanceof Error ? dialogError.name : 'Error' },
      }))
      try {
        dialog.showErrorBox('SAR Tracker could not start', content)
      } catch {
        // Keep the non-zero exit even when both operator surfaces are unavailable.
      }
    }
  }
  if (appIsReady && failureRuntimeLog !== undefined) {
    runtimeEvidenceWrites.push(startBestEffortStartupWrite(() => failureRuntimeLog.append({
      level: 'error',
      event: 'startup_failure_dialog_closed',
      fields: {},
    })))
  }
  const evidenceWriteResult = await waitForEvidenceWrites(Promise.allSettled([
    crashEvidenceWrite,
    ...runtimeEvidenceWrites,
  ]))
  const startupEvidenceService = electronRuntimeContext.startupEvidenceService
  let evidenceWriterStopped = true
  if (startupEvidenceService !== null && startupEvidenceService !== undefined) {
    try {
      if (evidenceWriteResult.completed) {
        await startupEvidenceService.close()
      } else {
        await startupEvidenceService.terminate()
      }
    } catch {
      evidenceWriterStopped = false
    }
  }
  if (!evidenceWriterStopped) {
    reportStartupEvidenceWriterStopFailure()
    return
  }
  // Give both crash evidence and best-effort runtime logging time to settle.
  // If a write remains stuck, stop its isolated worker before the supported
  // Electron exit path so the abandoned filesystem request cannot keep the app alive.
  await electronRuntimeContext.reporting?.beforeExit()
  exitAfterStartupFailure(1)
}

/** Starts one startup failure write without allowing a synchronous adapter throw to hide the fault. */
function startBestEffortStartupWrite(write) {
  try {
    return Promise.resolve(write())
  } catch {
    return Promise.resolve()
  }
}

/** Waits for ordinary evidence writes to finish and bounds only writes that remain pending. */
function waitForEvidenceWrites(evidenceWrites) {
  let timeout
  return Promise.race([
    Promise.resolve(evidenceWrites).then((value) => ({ completed: true, value })),
    new Promise((resolve) => {
      timeout = setTimeout(() => resolve({ completed: false }), EVIDENCE_WRITE_TIMEOUT_MS)
    }),
  ]).finally(() => clearTimeout(timeout))
}

/** Uses Electron's supported app exit in production and remains observable in Node tests. */
function exitAfterStartupFailure(exitCode) {
  if (typeof process.versions.electron === 'string') {
    app.exit(exitCode)
  } else {
    process.exit(exitCode)
  }
}

/** Adds bounded timeout details to the startup event without exposing arbitrary error text. */
function startupFailureLogFields(error) {
  const fields = { name: error instanceof Error ? error.name : 'Error' }
  if (error instanceof Error && error.code === 'ERR_SARTRACKER_EVIDENCE_WORKER') {
    fields.code = error.code
  }
  if (error instanceof StartupTimeoutError) {
    fields.stage = error.stage
    fields.timeoutMs = error.timeoutMs
    fields.elapsedMs = error.elapsedMs
  }
  if (error instanceof Error && error.code === 'ERR_SARTRACKER_NON_REGULAR_FILE') {
    fields.code = error.code
  }
  if (error instanceof Error && (error.code === 'ERR_SARTRACKER_PROFILE_UNWRITABLE' ||
      error.code === 'ERR_SARTRACKER_LIVE_STORAGE')) {
    fields.code = error.code
  }
  return fields
}

/** Carries the operator explanation for an unwritable profile into the startup fault path. */
function createUnwritableProfileError({ userDataPath, code }) {
  const description = describeUnwritableProfile(userDataPath, code)
  return Object.assign(new Error(`Profile folder is not writable (${code}).`), {
    code: 'ERR_SARTRACKER_PROFILE_UNWRITABLE',
    operatorMessage: description.message,
  })
}

/**
 * Exposes only a known-safe schema refusal or recovery action, without
 * assuming that startup diagnostics or crash records were writable.
 */
function startupFailureOperatorMessage(error) {
  if (error instanceof Error && (error.code === 'ERR_SARTRACKER_PROFILE_UNWRITABLE' ||
      error.code === 'ERR_SARTRACKER_LIVE_STORAGE')) {
    return error.operatorMessage
  }
  if (error instanceof StartupTimeoutError && error.stage === RENDERER_MOUNT_STAGE) {
    return `SAR Tracker opened, but its map screen did not start within ${Math.ceil(error.timeoutMs / 1_000)} seconds. The installed copy may be damaged or incomplete. No mission-data damage was confirmed. Reinstall SAR Tracker from the team's release, then start it again. If it still does not start, preserve the profile and contact support. The application will now close.`
  }
  if (error instanceof StartupTimeoutError) {
    return `SAR Tracker could not finish starting: the step "${error.stage}" was still in progress after ${Math.ceil(error.timeoutMs / 1_000)} seconds. This timeout does not mean the mission data is damaged; no corruption was confirmed. Preserve the profile and contact support before retrying. The application will now close.`
  }
  if (error instanceof Error && error.code === 'ERR_SARTRACKER_NON_REGULAR_FILE') {
    return 'SAR Tracker could not read a startup evidence file safely. No mission-data corruption was confirmed. Preserve the profile and contact support before retrying. The application will now close.'
  }
  if (error instanceof Error && error.code === 'ERR_SARTRACKER_EVIDENCE_WORKER') {
    return 'SAR Tracker could not safely initialize its isolated startup evidence writer. No mission-data corruption was confirmed. Preserve the profile and contact support before retrying. The application will now close.'
  }
  const message = error instanceof Error ? error.message : ''
  if (
    /^Cannot open mission store created by newer mission store schema \d+; this build supports schema \d+\.$/u.test(
      message,
    )
  ) {
    return `${message}\n\nThe mission database was left unchanged. Install a newer SAR Tracker build or use a compatible preserved profile. Do not overwrite or edit this profile.`
  }
  return 'SAR Tracker could not open its operational data safely. Preserve the profile and contact support before retrying. The application will now close.'
}

let diagnosticNotice = null
let deferredDiagnosticStatus = null

/** A system notification cannot stall the mission loop while no safe sheet owner exists. */
function showDiagnosticNotification(title, body, status) {
  try {
    const notification = new Notification({ title, body })
    const notice = {
      status,
      abort() {
        if (diagnosticNotice === notice) diagnosticNotice = null
        try {
          notification.close()
        } catch {
          // A dismissed OS notification must never prevent quit or a fatal response.
        }
      },
    }
    notification.once('close', () => {
      if (diagnosticNotice === notice) diagnosticNotice = null
    })
    notification.show()
    diagnosticNotice = notice
  } catch {
    console.warn('SAR Tracker diagnostic logging was interrupted.')
  }
}

/** Leave tracking independent of the dialog and replace any superseded notice. */
async function showDiagnosticInterruption(status) {
  if (terminalFaultState.phase !== 'none') return
  if (cleanExitInProgress) {
    deferredDiagnosticStatus = status
    return
  }
  diagnosticNotice?.abort()
  const controller = new AbortController()
  const notice = { status, abort: () => controller.abort() }
  diagnosticNotice = notice
  const recovered = status === 'recovered'
  const message = recovered ? 'Diagnostic logging resumed' : 'Diagnostic logging is unavailable'
  const detail = [
    'Some support records may be missing. Mission recording runs separately.',
    recovered ? 'Note the time for support.' : 'Note the time and restart SAR Tracker when it is safe to do so.',
  ].join(' ')
  const options = {
    type: 'warning', title: 'SAR Tracker', message, detail, buttons: ['OK'], signal: controller.signal,
  }
  try {
    if (process.platform === 'darwin') {
      // An unparented macOS alert is synchronous and ignores its abort signal.
      const owner = applicationWindows().find((window) =>
        !window.isDestroyed() && window.isVisible() && !window.isMinimized())
      if (!owner) return showDiagnosticNotification(message, detail, status)
      await dialog.showMessageBox(owner, options)
    } else {
      await dialog.showMessageBox(options)
    }
  } catch {
    if (!controller.signal.aborted) showDiagnosticNotification(message, detail, status)
  } finally {
    if (diagnosticNotice === notice) diagnosticNotice = null
  }
}

/**
 * Starts the SAR Tracker runtime once this process owns the single-instance lock.
 */
async function startElectronApp(startupWatchdog) {
  installValidationNetworkBlock()
  const userDataPath = app.getPath('userData')
  const startupEvidenceService = createStartupEvidenceService({
    userDataPath,
    utilityProcess,
    onInterruption: showDiagnosticInterruption,
    canRestart: () => !cleanExitInProgress && terminalFaultState.phase === 'none',
    enabled: typeof process.versions.electron === 'string',
  })
  const reporting = require('./desktop-reporting.cjs').createReporting({
    dir: userDataPath, local: startupEvidenceService.runtimeLog,
    packaged: app.isPackaged, version: require('../package.json').version,
  })
  const runtimeLog = reporting.log
  electronRuntimeContext.reporting = reporting
  const crashLog = startupEvidenceService.crashLog
  electronRuntimeContext.startupEvidenceService = startupEvidenceService
  electronRuntimeContext.runtimeLog = runtimeLog
  electronRuntimeContext.crashLog = crashLog
  await startupWatchdog.run(
    'startup evidence writer initialization',
    () => startupEvidenceService.ready,
  )
  if (gpuRenderingPreference.softwareRendering || gpuRenderingPreference.problem !== null) {
    void runtimeLog.append({
      level: gpuRenderingPreference.problem === null ? 'info' : 'warn',
      event: 'gpu_rendering_preference',
      fields: {
        softwareRendering: gpuRenderingPreference.softwareRendering,
        problem: gpuRenderingPreference.problem,
      },
    }).catch(() => undefined)
  }
  const storageDiagnostics = createStorageDiagnostics({
    userDataPath,
    runtimeLog,
    validationMode: validationUserDataPath !== undefined,
  })
  const [, previousSessionEndedUncleanly] = await startupWatchdog.runParallel([
    {
      stage: 'storage diagnostics initialization',
      operation: () => storageDiagnostics.initialize(),
    },
    {
      stage: 'previous crash-state inspection',
      operation: () => crashLog.hadUncleanShutdown(),
    },
  ])
  await startupWatchdog.run(
    'session start marker persistence',
    () => crashLog.markSessionStart(),
  )
  installCrashCapture(crashLog, runtimeLog)
  void runtimeLog.append({
    level: 'info',
    event: 'app_start',
    fields: {
      version: app.getVersion(),
      platform: process.platform,
      electron: process.versions.electron,
    },
  })
  const settingsStore = createElectronSettingsStore({
    userDataPath,
    getActiveMission: () => missionStore.getActiveMission(),
    safeStorage,
    runtimeLog,
  })
  const settingsAccess = createSettingsAccess({
    userDataPath, log: (entry) => appendRuntimeEvent(runtimeLog, entry),
  })
  for (const event of ['suspend', 'lock-screen']) powerMonitor?.on?.(event, settingsAccess.revokeAll)
  electronRuntimeContext.mapInstaller = settingsStore.mapInstaller
  void settingsStore.mapInstaller?.recover().catch(() => {
    appendRuntimeEvent(runtimeLog, { level: 'warn', event: 'map_import_cleanup_failed', fields: {} })
  })
  const loadRuntimeBootstrapSettings = async (forceConnect = false) =>
    applyTrackingSoakRuntimeOverride(
      await settingsStore.loadRuntimeBootstrapSettings(forceConnect),
      {
        validationUserDataPath,
        intervalInput: process.env.SARTRACKER_ELECTRON_SOAK_POLL_INTERVAL_MS,
      },
    )
  void settingsStore
    .loadRuntimeBootstrapSettings()
    .then((runtimeBootstrap) =>
      storageDiagnostics.configurePolling({
        configuredPollIntervalMs: runtimeBootstrap.trackingPollIntervalMs,
      }),
    )
    .catch(() => undefined)
  const runtimeFiles = createElectronRuntimeFiles({
    userDataPath,
    appVersion: app.getVersion(),
    versions: process.versions,
    platform: process.platform,
    safeStorageBackend: () =>
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unavailable',
    loadSettings: settingsStore.loadAppSettings,
    readRecentCrashes: () => crashLog.readRecent(10),
    // Recent tail plus earlier warnings, so a fault minutes ago survives tracking load [DON-336].
    readRecentLog: () => runtimeLog.readSupportEntries({ recentLimit: 1000, warningLimit: 500 }),
    readStorageDiagnostics: () => storageDiagnostics.readSupportSnapshot(),
  })
  const missionStore = await startupWatchdog.run(
    'mission store open and migration',
    () => createElectronMissionStore({
      userDataPath: app.getPath('userData'),
      createArchiveCorrectionUtilityProcess,
      storageDiagnostics,
      onCoverageChanged: (missionId, changeSeq, deliveryId) => {
        // Only the opaque renderer-generated token may accompany a revision.
        const event = { missionId, changeSeq }
        if (typeof deliveryId === 'string' && /^rejection-[0-9a-f]{16}$/u.test(deliveryId)) {
          event.projectedRejectionId = deliveryId
        }
        for (const window of applicationWindows()) {
          if (!window.webContents.isDestroyed()) {
            window.webContents.send(COVERAGE_CHANGED_CHANNEL, event)
          }
        }
      },
      onCoverageRendererFailed: (failure) => {
        for (const window of applicationWindows()) {
          if (!window.webContents.isDestroyed()) {
            window.webContents.send(COVERAGE_RENDERER_FAILED_CHANNEL, projectCoverageRendererFailure(failure))
          }
        }
      },
    }),
  )
  const adminAuthority = createAdminAuthority({
    userDataPath,
    settingsAccess,
    readMission: missionStore.getMission,
    readSubject: missionStore.readClosedEditSubject,
    readMissingHistory: missionStore.readMissingHistory,
    readConnection: async () => (await settingsStore.loadRuntimeBootstrapSettings(true)).trackingConfig ?? null,
    log: (entry) => appendRuntimeEvent(runtimeLog, entry),
  })
  for (const event of ['suspend', 'lock-screen']) powerMonitor?.on?.(event, adminAuthority.revokeAll)
  electronRuntimeContext.adminAuthority = adminAuthority
  const rendererTeardownCoordinator = createRendererTeardownCoordinator({
    ipcMain,
    missionStore,
    onDrainOverdue: createHungRendererEscalation(runtimeLog),
    onDrainOverdueFailed: (error, context) => appendRuntimeEvent(runtimeLog, {
      level: 'error',
      event: 'renderer_drain_escalation_failed',
      fields: { ...context, name: error instanceof Error ? error.name : typeof error },
    }),
  })
  electronRuntimeContext.rendererTeardownCoordinator = rendererTeardownCoordinator
  if (previousSessionEndedUncleanly) {
    await startupWatchdog.run(
      'previous-session renderer fence',
      () => rendererTeardownCoordinator.markRendererUnavailable(),
    )
  }
  void missionStore
    .info()
    .then((missionStoreInfo) =>
      storageDiagnostics.configureStore({
        schemaVersion: missionStoreInfo.schema_version,
      }),
    )
    .catch(() => undefined)
  const activeMission = await startupWatchdog.run(
    'active mission lookup',
    () => missionStore.getActiveMission(),
  )
  if (activeMission !== null) {
    await startupWatchdog.run(
      'mission restart diagnostic persistence',
      () => storageDiagnostics.recordRestart(missionCounterContext(activeMission)),
    )
  }
  const fileSystem = createElectronFileSystem({
    mapInstaller: settingsStore.mapInstaller,
    userDataPath: app.getPath('userData'),
    dialog: withTestMapPackageDialog(dialog),
    shell,
    getBrowserWindow: () => {
      const focused = BrowserWindow.getFocusedWindow()
      return isManualWindow(focused) ? applicationWindows()[0] : focused
    },
  })
  const logMarkerAttachmentFailure = (event) => {
    void runtimeLog.append({
      level: 'warn',
      event,
    }).catch(() => undefined)
  }
  const reportMarkerAttachmentCleanupFailure = () => logMarkerAttachmentFailure('marker_attachment_view_cleanup_failed')
  const markerAttachmentViewer = createMarkerAttachmentViewer({
    userDataPath,
    missionStore,
    shell,
    onCleanupFailure: reportMarkerAttachmentCleanupFailure,
  })
  void markerAttachmentViewer.prepare().catch(reportMarkerAttachmentCleanupFailure)
  registerMarkerAttachmentOpenHandler({
    ipcMain,
    validateIpcSender,
    viewer: markerAttachmentViewer,
    onOpenFailure: () => logMarkerAttachmentFailure('marker_attachment_open_failed'),
  })
  const openArchiveReviewStage = createArchiveReviewDesktopOpener({
    platform: process.platform,
    shell,
  })
  const archiveReviewSessionManager = createArchiveReviewSessionManager({
    archiveDirectory: path.join(userDataPath, 'archives'),
    reviewRoot: path.join(userDataPath, 'archive-review'),
    registry: Object.freeze({
      issueReviewTicket: (archiveId) => missionStore.issueMissionArchiveReviewTicket(archiveId),
      recordReviewOpened: (input) => missionStore.recordMissionArchiveReviewOpened(input),
      recordReviewClosed: (input) => missionStore.recordMissionArchiveReviewClosed(input),
      recordReviewMutationDenied: (input) =>
        missionStore.recordMissionArchiveReviewMutationDenied(input),
    }),
    openRestoredAttachment: (input) => openVerifiedRestoredAttachment({
      ...input,
      openPath: openArchiveReviewStage,
    }),
  })
  electronRuntimeContext.archiveReviewSessionManager = archiveReviewSessionManager
  await startupWatchdog.run(
    'archive review startup sweep',
    () => archiveReviewSessionManager.sweepStartup(),
  )
  const archiveCleanupStartupRecovery = await startupWatchdog.run(
    'interrupted archive cleanup recovery setup',
    () => startInterruptedMissionCleanupRecovery({
      missionStore,
      sessionManager: archiveReviewSessionManager,
      onFailure: ({ code }) => runtimeLog.append({
        level: 'error',
        event: 'archive_cleanup_restart_failed',
        fields: { code },
      }),
    }),
  )
  electronRuntimeContext.archiveCleanupStartupRecovery = archiveCleanupStartupRecovery
  void archiveCleanupStartupRecovery.completion.catch(() => runtimeLog.append({
    level: 'error',
    event: 'archive_cleanup_restart_lease_failed',
    fields: { code: 'ARCHIVE_CLEANUP_STARTUP_FAILED' },
  }).catch(() => undefined))
  const officialMapProxy = createElectronOfficialMapProxy({
    userDataPath,
    powerMonitor,
    fetch,
    loadSettings: settingsStore.loadAppSettings,
    onPackagesChanged: () => {
      for (const window of applicationWindows()) {
        if (!window.isDestroyed()) window.webContents.send(OFFICIAL_MAP_PACKAGES_CHANGED_CHANNEL)
      }
    },
  })
  electronRuntimeContext.officialMapProxy = officialMapProxy
  ipcMain.handle('sartracker:error-reporting', require('./desktop-reporting.cjs').reportingHandler({
    reporting, validateIpcSender, BrowserWindow, dialog,
  }))
  app.on('will-quit', reporting.stop)
  registerIpcHandlers(
    settingsStore,
    loadRuntimeBootstrapSettings,
    runtimeFiles,
    missionStore,
    fileSystem,
    officialMapProxy,
    crashLog,
    runtimeLog,
    archiveReviewSessionManager,
    previousSessionEndedUncleanly,
    settingsAccess,
  )
  // Watched GPX folders survive a restart per mission [DON-337].
  registerGpxWatchedFolderHandlers({
    ipcMain: missionIpcMain,
    validateIpcSender,
    watchedFolderStore: createGpxWatchedFolderStore({ userDataPath }),
    missionStore, userDataPath,
    fileSystem,
    logEvent: (entry) => runtimeLog.append(entry),
  })
  await createWindow(
    crashLog,
    runtimeLog,
    rendererTeardownCoordinator,
    archiveReviewSessionManager,
    startupWatchdog,
  )
  electronRuntimeContext.stopEventLoopDiagnostics = startEventLoopDiagnostics(storageDiagnostics)

  app.on('before-quit', (event) => {
    // Record an intentional shutdown so the next launch does not show a false
    // crash-recovery notice.
    event.preventDefault()
    if (terminalFaultState.blocksQuit()) {
      // A fault response owns exit, or the process holds the lock while a
      // diagnostic writer may still be live.
      showTerminalFaultNotice()
      return
    }
    void markCleanExitAndQuit(
      crashLog,
      officialMapProxy,
      rendererTeardownCoordinator,
      runtimeLog,
      missionStore,
      archiveReviewSessionManager,
      startupEvidenceService,
      markerAttachmentViewer,
    )
  })
}

/** Records one bounded event-loop delay summary every 30 seconds. */
function startEventLoopDiagnostics(storageDiagnostics) {
  const histogram = monitorEventLoopDelay({ resolution: 20 })
  histogram.enable()
  const intervalMs = 30_000
  const timer = setInterval(() => {
    const maximumDelayMs = histogram.max / 1_000_000
    const p99DelayMs = histogram.percentile(99) / 1_000_000
    histogram.reset()
    void storageDiagnostics
      .recordEventLoopSummary({
        intervalMs,
        maximumDelayMs,
        p99DelayMs,
      })
      .catch(() => undefined)
  }, intervalMs)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    histogram.disable()
  }
}

/**
 * Writes the clean-exit marker, treating failure as an unclean session.
 *
 * The marker only suppresses the next launch's unclean-shutdown checks, so a
 * missing marker fails safe: mission data is already drained and fenced, and
 * the next launch re-checks every unfinalized mission.
 */
async function markCleanExitFailSafe(crashLog, runtimeLog) {
  try {
    await crashLog.markCleanExit()
  } catch (error) {
    void Promise.resolve()
      .then(() => runtimeLog?.append({
        level: 'error',
        event: 'clean_exit_marker_unavailable',
        fields: {
          name: error instanceof Error ? error.name : 'Error',
          ...(typeof error?.code === 'string' ? { code: error.code.slice(0, 100) } : {}),
        },
      }))
      .catch(() => undefined)
  }
}

let cleanExitInProgress = false
// Pages whose tracking runtime was told to stop. Only a fresh page restarts it.
const trackingStoppedRenderers = new WeakSet()
// Reloads and navigations that have been issued but have not finished loading.
const pageReplacements = new WeakMap()
const PAGE_REPLACEMENT_WAIT_MS = 10_000
const PAGE_LOAD_FAILED_CODE = 'MAP_WINDOW_LOAD_FAILED'
const EVIDENCE_LOSS_UNRECORDED_CODE = 'EVIDENCE_LOSS_UNRECORDED'
// Chromium's ERR_ABORTED: a load that was stopped, or replaced by a newer one.
const LOAD_ABORTED = -3
// Pages whose load failed or was given up on. If one still arrives it must not track.
const abandonedPageLoads = new WeakSet()
// Pages refused new positions and a running mission: their drain has ended, however it ended.
const trackingRefusedRenderers = new WeakSet()
const TRACKING_STOPPED_REASON = 'tracking_stopped'
// Set once a quit starts closing the mission store, which cannot be reopened.
let missionServicesClosed = false
let missionStoreClosed = false
// Renderer crash recovery state [M-45].
let rendererFaultThisSession = false
// Crashes whose recovery has not settled; window-all-closed must not quit
// while any is outstanding.
let activeRendererWindowRecoveries = 0
// Bumped on every renderer crash so a recovery can tell that a newer crash
// took over while it was waiting [DON-359].
let rendererCrashSequence = 0
let rendererWindowRecoveries = 0
let operationalWindowRestore = null
const MAX_RENDERER_WINDOW_RECOVERIES = 3
async function markCleanExitAndQuit(
  crashLog,
  officialMapProxy,
  rendererTeardownCoordinator,
  runtimeLog,
  missionStore,
  archiveReviewSessionManager,
  startupEvidenceService,
  markerAttachmentViewer,
) {
  if (cleanExitInProgress) {
    return
  }
  cleanExitInProgress = true
  deferredDiagnosticStatus = diagnosticNotice?.status ?? null
  diagnosticNotice?.abort()
  try {
    // A retried quit skips the drain: it already succeeded, and the closed store
    // could not record a second one.
    if (!missionServicesClosed) {
      for (const window of applicationWindows()) await awaitPageReplacement(window.webContents)
      // Archive Review cleanup can fail, so try it while tracking is still live.
      // An archive correction keeps the order below: the mission store stops and
      // joins its worker, within the shutdown deadline, before the review closes.
      for (const window of applicationWindows()) {
        await closeArchiveReviewFor(
          archiveReviewSessionManager, window, 'app_shutdown', { deferActiveCorrection: true },
        )
      }
      for (const window of applicationWindows()) {
        await stopRendererTracking(window, 'app_quit', rendererTeardownCoordinator)
      }
      await rendererTeardownCoordinator.ensureUnexpectedRendererLossFenced()
      // Viewing cannot be re-enabled, so cancel it only once this quit can no
      // longer hand back a session that a reload would restore. Its files wait
      // for the flush.
      markerAttachmentViewer.cancelOpens()
      missionServicesClosed = true
      // The store may now fail or take minutes to stop with the window open.
      for (const window of applicationWindows()) announceTrackingStopped(window.webContents)
    } else if (!missionStoreClosed) {
      // The window may have crashed since the failed quit. The stopped store can
      // still record that loss, and must before the process exits.
      await ensureHeldQuitLossFenced(rendererTeardownCoordinator)
    }
    if (!missionStoreClosed) {
      await prepareMissionStoreForExit(missionStore, runtimeLog)
      // Join correction/restore workers before the review manager sweeps their
      // session and staging inputs; otherwise shutdown can delete a live worker's
      // source bytes mid-read. The review's last records need the open database.
      try {
        await archiveReviewSessionManager.prepareClose()
      } catch (error) {
        throw asArchiveReviewCloseFailure(error)
      }
    }
    officialMapProxy.close?.()
    if (!missionStoreClosed) {
      missionStore.close()
      missionStoreClosed = true
    }
    // Only a store that has closed is a clean exit. The marker comes straight
    // after it, so little can stop it being written; if the app does die in
    // between, the next launch runs its checks, which is the safe side [DON-480].
    // A fatal response that withheld relaunch left this session unclean; the
    // next launch must still run its unclean-shutdown mission checks.
    // A renderer crash this session also keeps it unclean, so the next launch
    // shows the crash-recovery notice even after a replacement window [M-45].
    if (terminalFaultState.allowsCleanExitMarker() && !rendererFaultThisSession) {
      await markCleanExitFailSafe(crashLog, runtimeLog)
    }
    // Before the log writer stops, so a failure to clear the photo viewing
    // copies is recorded [DON-480]. It is bounded and never rejects.
    await markerAttachmentViewer.close()
    try {
      await startupEvidenceService?.close()
    } catch {
      reportQuitEvidenceWriterStopFailure(runtimeLog)
      return
    }
    await electronRuntimeContext.reporting?.beforeExit()
    app.exit(0)
  } catch (error) {
    // Once services have closed, the report below holds the session: it is
    // never reopened for use, but the operator can retry the quit.
    cleanExitInProgress = false
    reportUnsafeRendererTeardown(error, runtimeLog, { reporter: 'quit' })
    // A failed quit can return control to the operator. Restore the latest
    // cancelled or suppressed notice, including a writer lost during teardown.
    if (deferredDiagnosticStatus !== null) {
      const status = deferredDiagnosticStatus
      deferredDiagnosticStatus = null
      void showDiagnosticInterruption(status)
    }
  }
}

/** Joins or retries the record of a window lost since a failed quit, naming a failure as that. */
async function ensureHeldQuitLossFenced(rendererTeardownCoordinator) {
  try {
    await rendererTeardownCoordinator.ensureUnexpectedRendererLossFenced()
  } catch (error) {
    throw Object.assign(new Error('The lost map window could not be recorded.', { cause: error }), {
      code: EVIDENCE_LOSS_UNRECORDED_CODE,
    })
  }
}

/**
 * Prepares the mission store to close. When shutdown misses its deadline the
 * session is held (no second quit, fault relaunch or new window), the operator
 * is told why it is still open, and the close is retried once the outstanding
 * work has settled [DON-331] [DON-333].
 */
async function prepareMissionStoreForExit(missionStore, runtimeLog) {
  for (;;) {
    try {
      await missionStore.prepareClose()
      return
    } catch (error) {
      if (error?.code !== 'SHUTDOWN_DEADLINE_EXCEEDED' || typeof missionStore.whenShutdownSettled !== 'function') {
        throw error
      }
      void runtimeLog?.append({
        level: 'error',
        event: 'app_quit_refused',
        fields: { reason: error.backupInProgress === true ? 'backup_in_progress' : 'shutdown_deadline' },
      })
      if (terminalFaultState.phase !== 'shutdown-refused') {
        terminalFaultState.holdForRefusedShutdown(error.backupInProgress === true
          ? SHUTDOWN_BACKUP_IN_PROGRESS_NOTICE
          : SHUTDOWN_WORK_IN_PROGRESS_NOTICE)
        showTerminalFaultNotice()
      }
      await missionStore.whenShutdownSettled()
    }
  }
}

app.on('window-all-closed', () => {
  if (!startupWindowReady) return
  // A crashed renderer's window is being replaced; quitting here would end the
  // session silently and stop tracking [M-45].
  if (activeRendererWindowRecoveries > 0) return
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', async () => {
  if (!startupWindowReady) return
  if (retryFailedShutdownWithoutWindow()) return
  if (applicationWindows().length === 0 && windowRecoveryAllowed()) {
    try {
      await restoreOperationalWindow()
    } catch (error) {
      reportUnsafeRendererRestore(error, electronRuntimeContext.runtimeLog)
    }
  }
})

/**
 * Retries a failed quit when its window has since gone (for example after a
 * renderer crash), so the held process can always be closed.
 *
 * @returns true when a retry was requested
 */
function retryFailedShutdownWithoutWindow() {
  if (terminalFaultState.phase !== 'shutdown-failed' || applicationWindows().length > 0) return false
  app.quit()
  return true
}

/**
 * True while this process may still open an operational window: startup
 * finished and no quit or terminal fault response owns the process [DON-359].
 */
function windowRecoveryAllowed() {
  return startupWindowReady && !cleanExitInProgress && terminalFaultState.phase === 'none'
}

/**
 * Opens a replacement operational window once the lost renderer's evidence and
 * archive fences are durable. Concurrent callers (crash recovery and macOS
 * activate) share one attempt so only one replacement opens. Resolves to the
 * new window, or null when a quit or fault response took over while the fences
 * settled, so no window is opened behind it [DON-359].
 */
function restoreOperationalWindow() {
  if (operationalWindowRestore !== null) return operationalWindowRestore
  const restore = (async () => {
    // Only the fence this restore waited for may be cleared: a crash while the
    // restore is in flight installs a newer fence that must still hold [DON-359].
    const awaitedFence = electronRuntimeContext.archiveReviewRendererLossFence
    await awaitArchiveReviewRendererLossFence()
    await electronRuntimeContext.rendererTeardownCoordinator
      ?.ensureUnexpectedRendererLossFenced()
    if (!windowRecoveryAllowed()) return null
    const window = await createWindow(
      electronRuntimeContext.crashLog,
      electronRuntimeContext.runtimeLog,
      electronRuntimeContext.rendererTeardownCoordinator,
      electronRuntimeContext.archiveReviewSessionManager,
    )
    if (electronRuntimeContext.archiveReviewRendererLossFence === awaitedFence) {
      electronRuntimeContext.archiveReviewRendererLossFence = null
    }
    return window
  })()
  operationalWindowRestore = restore
  void restore.then(() => undefined, () => undefined).finally(() => {
    if (operationalWindowRestore === restore) operationalWindowRestore = null
  })
  return restore
}

/**
 * Reopens the map window after its renderer crashed, on every platform, and
 * tells the operator what happened [M-45]. Repeated crashes stop after
 * MAX_RENDERER_WINDOW_RECOVERIES so a crash loop ends in a visible message
 * rather than flashing windows.
 */
async function recoverOperationalWindowAfterCrash(reason, runtimeLog) {
  const crashSequence = rendererCrashSequence
  try {
    if (!windowRecoveryAllowed()) {
      appendRecoveryEvent(runtimeLog, 'info', 'renderer_window_recovery_cancelled', reason)
      return
    }
    // A restore already in flight was for an earlier crash; let it settle so
    // only one replacement is being built at a time. Its own recovery sees
    // this newer crash and stands down.
    if (operationalWindowRestore !== null) {
      await operationalWindowRestore.then(() => undefined, () => undefined)
    }
    if (crashSequence !== rendererCrashSequence) return
    if (!windowRecoveryAllowed()) {
      appendRecoveryEvent(runtimeLog, 'info', 'renderer_window_recovery_cancelled', reason)
      return
    }
    if (rendererWindowRecoveries >= MAX_RENDERER_WINDOW_RECOVERIES) {
      appendRecoveryEvent(runtimeLog, 'error', 'renderer_window_recovery_limit_reached', reason)
      try {
        dialog.showErrorBox(
          'SAR Tracker map window keeps crashing',
          `The map window has crashed ${rendererWindowRecoveries + 1} times in this session, so SAR Tracker will close instead of reopening it again. Start SAR Tracker again; the crash-recovery notice will show what was affected. If it keeps crashing, keep this laptop's SAR Tracker data folder and contact support.`,
        )
      } catch {
        // The runtime log above keeps the decision in headless contexts.
      }
      app.quit()
      return
    }
    rendererWindowRecoveries += 1
    let window
    try {
      window = await restoreOperationalWindow()
    } catch (error) {
      // A quit, fault response or newer crash that began meanwhile owns what
      // happens next; the newer crash runs its own recovery.
      if (!windowRecoveryAllowed()) return
      if (crashSequence !== rendererCrashSequence) {
        appendRecoveryEvent(runtimeLog, 'warn', 'renderer_window_recovery_superseded', reason)
        return
      }
      reportUnsafeRendererRestore(error, runtimeLog)
      return
    }
    if (window === null) {
      appendRecoveryEvent(runtimeLog, 'info', 'renderer_window_recovery_cancelled', reason)
      return
    }
    if (crashSequence !== rendererCrashSequence || window.isDestroyed()) {
      // The replacement itself crashed before it was ready; that crash's
      // recovery reports the outcome, so this one must not claim success.
      appendRecoveryEvent(runtimeLog, 'warn', 'renderer_window_recovery_superseded', reason)
      return
    }
    appendRecoveryEvent(runtimeLog, 'warn', 'renderer_window_recovered', reason)
    void Promise.resolve()
      .then(() => dialog.showMessageBox(window, {
        type: 'warning',
        title: 'SAR Tracker map window reopened',
        message: `The map window ${describeRendererLoss(reason)}. SAR Tracker has reopened it.`,
        detail: 'Reopen the active mission if it is not showing, then check that tracking is live and team positions are updating. Anything shown in the old window but not yet saved may be missing; the crash is recorded in diagnostics.',
        buttons: ['OK'],
      }))
      .catch(() => undefined)
  } finally {
    activeRendererWindowRecoveries = Math.max(0, activeRendererWindowRecoveries - 1)
  }
}

/** Records one crash-recovery decision without letting a log failure escape. */
function appendRecoveryEvent(runtimeLog, level, event, reason) {
  void Promise.resolve()
    .then(() => runtimeLog?.append({
      level,
      event,
      fields: { reason: reason ?? 'unknown', recoveries: rendererWindowRecoveries },
    }))
    .catch(() => undefined)
}

/** Describes a render-process-gone reason in words a volunteer can act on. */
function describeRendererLoss(reason) {
  switch (reason) {
    case 'oom':
      return 'ran out of memory and closed'
    case 'killed':
      return 'was stopped by the system'
    case 'launch-failed':
      return 'could not start'
    case 'integrity-failure':
      return 'failed a code integrity check and closed'
    default:
      return 'crashed'
  }
}

/** Retries only archive plaintext cleanup while retaining the one-shot crash/evidence fence. */
async function awaitArchiveReviewRendererLossFence() {
  const fence = electronRuntimeContext.archiveReviewRendererLossFence
  if (fence === null) return
  await fence.evidenceFence
  try {
    await fence.archiveCleanupPromise
    return
  } catch {}
  if (fence.retryPromise === null) {
    const retry = Promise.resolve().then(() =>
      fence.sessionManager.closeForSender(fence.senderId))
    fence.retryPromise = retry
    void retry.then(() => {
      fence.archiveCleanupPromise = Promise.resolve()
    }, () => undefined).finally(() => {
      if (fence.retryPromise === retry) fence.retryPromise = null
    })
  }
  await fence.retryPromise
}
