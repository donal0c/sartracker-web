import type { GpxWatchedFolderStoreBoundary, WatchedGpxDirectoryListing } from '../gpx/start-gpx-runtime'
import type { MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
import type { MarkerAttachmentBoundary } from '../../infrastructure/marker-attachment-store/marker-attachment-boundary'
import {
  applyDrawingController,
  applyDrawingRuntime,
} from '../drawings/drawing-store'
import { startBreadcrumbRemovalRuntime } from '../breadcrumb-removals/breadcrumb-removal-runtime'
import { startDrawingRuntime } from '../drawings/start-drawing-runtime'
import { clearDrawingFailure, reportDrawingFailure } from '../layers/layer-visibility-save-store'
import { saveNewDrawingShown } from '../layers/new-drawing-save'
import { applyGpxController, applyGpxRuntime } from '../gpx/gpx-store'
import {
  startGpxRuntime,
  type GpxImportFileInput,
} from '../gpx/start-gpx-runtime'
import {
  applyHelicopterController,
  applyHelicopterRuntime,
} from '../helicopters/helicopter-store'
import { startHelicopterRuntime } from '../helicopters/start-helicopter-runtime'
import { applyMarkerController, applyMarkerRuntime } from '../markers/marker-store'
import { startMarkerRuntime } from '../markers/start-marker-runtime'
import {
  applyMissionGovernanceController,
  applyMissionGovernanceRuntime,
  applyMissionRuntime,
  applyMissionRuntimeController,
  useMissionStore,
} from '../mission/mission-store'
import { startMissionGovernanceRuntime } from '../mission/start-mission-governance-runtime'
import { startMissionRuntime } from '../mission/start-mission-runtime'
import {
  applyOutingController,
  applyOutingRuntime,
} from '../outings/outing-store'
import {
  hasOutingStoreBoundary,
  startOutingRuntime,
} from '../outings/start-outing-runtime'
import {
  applyParticipantController,
  applyParticipantRuntime,
  useParticipantStore,
} from '../participants/participant-store'
import {
  hasParticipantStoreBoundary,
  startParticipantRuntime,
} from '../participants/start-participant-runtime'
import { resolveParticipantMissionId } from '../participants/participant-mission-context'
import type { AutosaveSyncReason } from '../persistence/autosave-status-store'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'
import { syncDefaultParticipantGroup } from '../participants/sync-default-participant-group'
import { loadAppSettings } from '../../infrastructure/settings-store/tauri-settings-store'

/**
 * Mission store surface required by the six core feature runtimes. Derived
 * from the union of all feature controllers' Pick<> requirements so callers
 * can supply either the real Tauri store or a browser-harness store without
 * widening any individual controller's contract.
 */
export type CoreFeatureRuntimeMissionStore = Pick<
  MissionStore,
  | 'createMission'
  | 'listMissions'
  | 'getIngestEvidenceHealth'
  | 'getRecoverableMission'
  | 'pauseMission'
  | 'resumeMission'
  | 'holdMissionForRecovery'
  | 'resumeRecoveredMission'
  | 'finishMission'
  | 'createOuting'
  | 'endOuting'
  | 'renameOuting'
  | 'editOutingBoundaries'
  | 'listOutings'
  | 'readOutingFixSummary'
  | 'cancelOutingFixSummary'
  | 'listDevices'
  | 'readBreadcrumbRemovals'
  | 'previewBreadcrumbRemoval'
  | 'cancelBreadcrumbRemovalPreview'
  | 'confirmBreadcrumbRemoval'
  | 'restoreBreadcrumbRemoval'
  | 'selectMissionParticipants'
  | 'addMissionParticipant'
  | 'removeMissionParticipant'
  | 'listMissionParticipants'
  | 'recordGroupMembershipEvents'
  | 'listGroupMembershipEvents'
  | 'listParticipantBackfillCheckpoints'
  | 'finalizeMission'
  | 'listMissionArchives'
  | 'getMissionCleanupEligibility'
  | 'startMissionCleanup'
  | 'resumeMissionCleanup'
  | 'issueMissionArchiveRecoveryCode'
  | 'cancelMissionArchiveOperation'
  | 'acknowledgeIngestEvidenceLoss'
  | 'unlockFinalizedMission'
  | 'listMarkers'
  | 'upsertMarker'
  | 'deleteMarker'
  | 'listDrawings'
  | 'upsertDrawing'
  | 'createDrawingShown'
  | 'deleteDrawing'
  | 'listHelicopters'
  | 'upsertHelicopter'
  | 'deleteHelicopter'
  | 'listGpxImports'
  | 'upsertGpxImport'
  | 'deleteGpxImport'
  | 'listRetiredGpxPage'
  | 'restoreGpxImport'
  | 'importGpxEvidencePaths'
>

export type GpxWatchSource = {
  readonly scanAreaTree?: (missionId: string, root: string) => Promise<{ paths: readonly string[]; warning?: string }>
  readonly listDirectoryFiles: (
    directoryPath: string,
  ) => Promise<readonly GpxImportFileInput[]>
  readonly listDirectoryPaths?: (directoryPath: string) => Promise<readonly string[]>
  readonly listWatchedDirectoryPaths?: (directoryPath: string) => Promise<WatchedGpxDirectoryListing>
}

export type CoreFeatureRuntimeOptions = {
  readonly missionStore: CoreFeatureRuntimeMissionStore
  readonly attachmentAdapter: MarkerAttachmentBoundary
  readonly missionModelEnabled?: boolean
  readonly gpxWatchSource?: GpxWatchSource
  /** Keeps watched GPX folders across a restart; Electron only [DON-337]. */
  readonly gpxWatchedFolderStore?: GpxWatchedFolderStoreBoundary
  readonly requestAutosaveSync?: (reason: AutosaveSyncReason) => Promise<void>
  readonly now?: () => Date
  readonly startMissionRuntime?: typeof startMissionRuntime
  readonly startMissionGovernanceRuntime?: typeof startMissionGovernanceRuntime
  readonly startOutingRuntime?: typeof startOutingRuntime
  readonly startParticipantRuntime?: typeof startParticipantRuntime
  readonly startMarkerRuntime?: typeof startMarkerRuntime
  readonly startDrawingRuntime?: typeof startDrawingRuntime
  readonly startHelicopterRuntime?: typeof startHelicopterRuntime
  readonly startGpxRuntime?: typeof startGpxRuntime
}

export type CoreFeatureRuntimeHandles = {
  readonly missionRuntimeController: Awaited<ReturnType<typeof startMissionRuntime>>
  readonly missionGovernanceController: Awaited<
    ReturnType<typeof startMissionGovernanceRuntime>
  >
  readonly outingRuntimeController: Awaited<ReturnType<typeof startOutingRuntime>> | null
  readonly participantRuntimeController: Awaited<ReturnType<typeof startParticipantRuntime>> | null
  readonly markerRuntimeController: Awaited<ReturnType<typeof startMarkerRuntime>>
  readonly drawingRuntimeController: Awaited<ReturnType<typeof startDrawingRuntime>>
  readonly helicopterRuntimeController: Awaited<
    ReturnType<typeof startHelicopterRuntime>
  >
  readonly gpxRuntimeController: Awaited<ReturnType<typeof startGpxRuntime>>
  readonly dispose: () => void
}

/**
 * Wires the core feature runtimes — mission, mission governance, outing,
 * marker, drawing, helicopter, GPX — and registers their controllers with the global
 * stores. The registration order encodes initialization dependencies and must
 * not change without coordinated review.
 *
 * Both `startAppRuntime` (production) and `startMissionBrowserHarness`
 * (browser-harness mode) delegate here so a new feature controller cannot be
 * added in only one of the two paths.
 */
export async function startCoreFeatureRuntimes(
  options: CoreFeatureRuntimeOptions,
): Promise<CoreFeatureRuntimeHandles> {
  const startMission = options.startMissionRuntime ?? startMissionRuntime
  const startGovernance =
    options.startMissionGovernanceRuntime ?? startMissionGovernanceRuntime
  const startOuting = options.startOutingRuntime ?? startOutingRuntime
  const startParticipant = options.startParticipantRuntime ?? startParticipantRuntime
  const startMarker = options.startMarkerRuntime ?? startMarkerRuntime
  const startDrawing = options.startDrawingRuntime ?? startDrawingRuntime
  const startHelicopter = options.startHelicopterRuntime ?? startHelicopterRuntime
  const startGpx = options.startGpxRuntime ?? startGpxRuntime

  // The six per-feature cleanups are pushed in registration order. The disposer
  // walks them in reverse so callers can safely reset wiring without having to
  // know the registration order. Today none of the six controllers expose a
  // cleanup hook; the seam exists so future runtimes can plug one in without
  // changing the boot contract.
  const cleanups: (() => void)[] = []
  let participantRuntimeController: Awaited<
    ReturnType<typeof startParticipantRuntime>
  > | null = null

  const missionRuntimeController = await startMission({
    missionStore: options.missionStore,
    applyRuntime: applyMissionRuntime,
    runMissionFinish: (missionId, finish) => participantRuntimeController === null
      ? finish()
      : participantRuntimeController.runWithMembershipFinishFence(missionId, finish),
    ...(options.requestAutosaveSync !== undefined
      ? { requestAutosaveSync: options.requestAutosaveSync }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  applyMissionRuntimeController(missionRuntimeController)
  cleanups.push(() => undefined)

  const missionGovernanceController = await startGovernance({
    missionStore: options.missionStore,
    applyRuntime: applyMissionGovernanceRuntime,
    ...(options.requestAutosaveSync !== undefined
      ? { requestAutosaveSync: options.requestAutosaveSync }
      : {}),
  })
  applyMissionGovernanceController(missionGovernanceController)
  cleanups.push(() => undefined)

  const missionModelEnabled = options.missionModelEnabled ?? true
  const outingRuntimeController = missionModelEnabled && hasOutingStoreBoundary(options.missionStore)
    ? await startOuting({
        outingStore: options.missionStore,
        applyRuntime: applyOutingRuntime,
      })
    : null
  if (outingRuntimeController !== null) {
    applyOutingController(outingRuntimeController)
    cleanups.push(() => undefined)
  } else {
    applyOutingController(null)
  }

  startBreadcrumbRemovalRuntime(options.missionStore)

  participantRuntimeController =
    missionModelEnabled && hasParticipantStoreBoundary(options.missionStore)
      ? await startParticipant({
          participantStore: options.missionStore,
          isIdle: () => useMissionStore.getState().phase === 'idle',
          readCurrentMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
          applyRuntime: applyParticipantRuntime,
          readCatalogueSource: () => useParticipantStore.getState().catalogueSource,
        })
      : null
  if (participantRuntimeController !== null) {
    applyParticipantController(participantRuntimeController)
    const missionState = useMissionStore.getState()
    const participantMissionId = resolveParticipantMissionId(missionState)
    if (participantMissionId !== null) {
      await participantRuntimeController.refreshMission(participantMissionId)
    }
    cleanups.push(typeof window === 'undefined'
      ? () => undefined
      : syncDefaultParticipantGroup(participantRuntimeController, loadAppSettings, window))
  } else {
    applyParticipantController(null)
  }

  const markerRuntimeController = await startMarker({
    markerStore: options.missionStore,
    attachmentStore: options.attachmentAdapter,
    applyRuntime: applyMarkerRuntime,
    recordDiagnosticEvent,
  })
  applyMarkerController(markerRuntimeController)
  cleanups.push(() => undefined)

  // Failed drawing and helicopter changes name the mission they were for, even after it closes [DON-406, DON-466].
  const failureNotes = {
    reportFailure: reportDrawingFailure,
    clearFailure: clearDrawingFailure,
    missionName: (missionId: string) => {
      const mission = useMissionStore.getState().currentMission
      return mission?.id === missionId ? mission.name : null
    },
  }
  const drawingRuntimeController = await startDrawing({
    drawingStore: options.missionStore,
    applyRuntime: applyDrawingRuntime,
    // A new drawing and its layer being shown are one store transaction [DON-406].
    saveNewDrawing: (input) => saveNewDrawingShown(options.missionStore, input),
    ...failureNotes,
  })
  applyDrawingController(drawingRuntimeController)
  cleanups.push(() => undefined)

  const helicopterRuntimeController = await startHelicopter({
    helicopterStore: options.missionStore,
    applyRuntime: applyHelicopterRuntime,
    ...failureNotes,
  })
  applyHelicopterController(helicopterRuntimeController)
  cleanups.push(() => undefined)

  const gpxRuntimeController = await startGpx({
    gpxStore: options.missionStore,
    applyRuntime: applyGpxRuntime,
    ...(options.gpxWatchSource !== undefined
      ? { watchSource: options.gpxWatchSource }
      : {}),
    ...(options.gpxWatchedFolderStore !== undefined
      ? { watchedFolderStore: options.gpxWatchedFolderStore }
      : {}),
  })
  applyGpxController(gpxRuntimeController)
  cleanups.push(() => undefined)

  return {
    missionRuntimeController,
    missionGovernanceController,
    outingRuntimeController,
    participantRuntimeController,
    markerRuntimeController,
    drawingRuntimeController,
    helicopterRuntimeController,
    gpxRuntimeController,
    dispose: () => {
      for (const cleanup of [...cleanups].reverse()) {
        cleanup()
      }
    },
  }
}
