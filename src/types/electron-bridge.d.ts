import type { WatchedGpxDirectoryListing } from '../features/gpx/start-gpx-runtime'
import type {
  AppSettings,
  AppSettingsDraft,
  OfficialMapPackageSettings,
  RuntimeBootstrapSettings,
} from '../features/settings/settings-types'
import type { LayerCatalogStore } from '../infrastructure/layer-catalog-store/tauri-layer-catalog-store'
import type {
  MissionArchiveProgress,
  MissionStore,
} from '../infrastructure/mission-store/tauri-mission-store'
import type { DiagnosticEvent } from '../features/diagnostics/diagnostic-event-log'
import type { ArchiveReviewBridge } from '../infrastructure/archive-review/archive-review-types'
import type { BreadcrumbQueryTransport } from '../infrastructure/mission-store/breadcrumb-query-client'
import type { OfficialMapViewRequest, OfficialMapViewQualification } from '../features/map/official-map-view-qualification'

export type DiscoveryPreview = {
  readonly sampled: number
  readonly uncertain: number
  readonly bounds: readonly [number, number, number, number]
  readonly outline: readonly (readonly [number, number])[]
  readonly currentBounds: readonly [number, number, number, number] | null
  readonly ticket: string
  readonly free: number
  readonly estimate: number
  readonly artwork: string | null
  readonly replacing: boolean
}

export type OfficialMapImportProgress = {
  readonly phase: 'preview' | 'source' | 'prepare' | 'copy' | 'integrity' | 'tiles' | 'hash'
  readonly completed: number
  readonly total: number | null
}

export type ElectronTraccarHttpRequest = {
  readonly requestId?: string
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string | null
  readonly timeoutMs: number | null
}

export type ElectronTraccarHttpResponse = {
  readonly status: number
  readonly statusText: string
  readonly headers: Record<string, string>
  readonly body: string
}

export type ElectronOfficialMapTileResponse = {
  readonly sourceZoom?: number
  readonly discovery?: 'overview' | 'online' | 'missing'
  readonly contentType: string
  readonly bytesBase64: string
}

export type CrashRecoveryCrash = {
  readonly ts: string
  readonly kind: string
  readonly summary: string
  readonly detail?: string
}

export type CrashRecoveryState = {
  readonly uncleanShutdown: boolean
  readonly lastCrash: CrashRecoveryCrash | null
}

export type SupportBundleTimeFrame = {
  readonly incidentAt: string
  readonly beforeMinutes: number
  readonly afterMinutes: number
}

export type SupportBundleExportOptions = {
  readonly timeFrame?: SupportBundleTimeFrame
}

/** A temporary tracking password is never sent back, only whether one is in use. */
export type TemporaryLoginReply = {
  readonly code: 'active' | 'none' | 'invalid' | 'busy' | 'noMission' | 'unavailable'
    | 'savedWorks' | 'refused' | 'unreachable' | 'changed'
}

export type SarTrackerElectronBridge = {
  /** With no input, says whether one is in use, or cannot be because the saved login is not a username login. */
  readonly temporaryTrackingLogin?: (input?: { readonly password: string }) => Promise<TemporaryLoginReply>
  readonly what3words?: import('../features/coordinates/what3words').WordRequest
  readonly checkOfficialMapView?: (request: OfficialMapViewRequest) => Promise<OfficialMapViewQualification>
  readonly onOfficialMapPackagesChanged?: (listener: () => void) => () => void
  readonly errorReporting?: (choice?: boolean) => Promise<boolean | null>
  readonly loadAppSettings: () => Promise<AppSettings>
  readonly saveOrdinarySettings?: (input: Pick<AppSettingsDraft, 'weather'>) => Promise<AppSettings>
  readonly loadSettingsAccess?: () => Promise<import('../features/settings/settings-access-types').SettingsAccessStatus>
  readonly settingsAccess?: (
    input: import('../features/settings/settings-access-types').SettingsAccessAction,
  ) => Promise<import('../features/settings/settings-access-types').SettingsAccessReply>
  readonly adminAccess?: import('../features/admin-sign-off/admin-access-types').AdminAccessPort
  readonly saveAppSettings: (input: AppSettingsDraft) => Promise<AppSettings>
  readonly testTrackingConnection?: (input: AppSettingsDraft) => Promise<{
    readonly ok: boolean
    readonly message: string
  }>
  readonly loadRuntimeBootstrapSettings: (
    forceConnect: boolean,
  ) => Promise<RuntimeBootstrapSettings>
  readonly readTrackingCache: () => Promise<string | null>
  readonly writeTrackingCache: (contents: string) => Promise<string>
  readonly exportDiagnosticsReport: (input: {
    readonly fileName: string
    readonly contents: string
  }) => Promise<string>
  readonly exportSupportBundle?: (input: {
    readonly fileName: string
    readonly contents: string
    readonly timeFrame?: SupportBundleTimeFrame
  }) => Promise<string>
  readonly readCrashRecoveryState?: () => Promise<CrashRecoveryState>
  readonly recordDiagnosticEvent?: (input: DiagnosticEvent) => Promise<void>
  readonly chooseGpxFilePaths: () => Promise<readonly string[]>
  readonly chooseGpxDirectoryPath: () => Promise<string | null>
  readonly chooseOfficialMapSourceFilePath?: () => Promise<string | null>
  readonly chooseOfficialMapPackagePath?: () => Promise<string | null>
  readonly onOfficialMapPackageProgress?: (listener: (progress: OfficialMapImportProgress) => void) => () => void
  readonly cancelOfficialMapPackageImport?: () => Promise<void>
  readonly discardOfficialMapPackageImport?: (packagePath: string) => Promise<void>
  readonly previewDiscoveryGeoTiff?: (sourcePath: string) => Promise<DiscoveryPreview>
  readonly importOfficialMapPackage?: (input: {
    readonly ticket?: string
    readonly sourcePath: string
    readonly mapId: string
  }) => Promise<{
    readonly packagePath: string
    readonly sizeBytes: number
    readonly replacedExisting: boolean
    readonly details?: Pick<OfficialMapPackageSettings,
      'bounds' | 'minZoom' | 'maxZoom' | 'tileCount' | 'tileFormat' | 'createdAt' | 'verifiedAt'>
    readonly message: string
  }>
  readonly listGpxDirectoryPaths: (directoryPath: string) => Promise<readonly string[]>
  readonly listWatchedGpxDirectoryPaths: (directoryPath: string) => Promise<WatchedGpxDirectoryListing>
  readonly listGpxAreaFolders: (missionId: string, root: string) => Promise<{ names: readonly string[]; incomplete: boolean }>
  readonly previewGpxAreaTree: (missionId: string, root: string) => Promise<{ folders: number; files: number; examples: string[]; warning?: string }>
  readonly scanGpxAreaTree: (missionId: string, root: string) => Promise<{ paths: readonly string[]; warning?: string }>
  readonly createGpxAreaFolder: (missionId: string, root: string, name: string) => Promise<string>
  readonly checkGpxAreaFolder: (missionId: string, root: string, name: string) => Promise<string>
  /** Folders saved as watched for a mission; re-allows them for listing after a restart [DON-337]. */
  readonly readGpxSources: NonNullable<import('../features/gpx/start-gpx-runtime').GpxWatchedFolderStoreBoundary['readGpxSources']>
  readonly moveGpxFile: import('../features/gpx/gpx-source-state').GpxFileMove
  readonly loadWatchedGpxFolders: (missionId: string) => Promise<{ readonly paths: readonly string[]; readonly warning?: string; readonly areaRoot?: string; readonly pendingAreaRoot?: string }>
  /** Replaces the mission's saved watched folders; only folders chosen by the operator are accepted [DON-337]. */
  readonly saveWatchedGpxFolders: (input: { readonly missionId: string; readonly paths: readonly string[]; readonly areaRoot?: string | null }) => Promise<{ readonly paths: readonly string[]; readonly warning?: string }>
  readonly ingestMarkerAttachment: (input: {
    readonly missionId: string
    readonly fileName: string
    readonly bytesBase64: string
  }) => Promise<string>
  readonly openSavedMarkerAttachment: (input: {
    readonly missionId: string
    readonly markerId: string
  }) => Promise<void>
  /**
   * Opens a disposable copy of a marker attachment from live Mission Review.
   * `attachmentPath` is the one on screen: a different saved one is refused.
   */
  readonly openReviewedMarkerAttachment: (input: {
    readonly missionId: string
    readonly markerId: string
    readonly attachmentPath: string
  }) => Promise<{ readonly retainedFolder: string | null }>
  readonly openExternalPath: (path: string) => Promise<void>
  readonly openExternalUrl?: (url: string) => Promise<void>
  readonly fetchOfficialMapTile?: (url: string) => Promise<ElectronOfficialMapTileResponse>
  readonly readGpuRenderingState?: () => Promise<{
    readonly softwareRendering: boolean
    readonly problem: string | null
  }>
  readonly restartWithSoftwareRendering?: () => Promise<void>
  readonly onCoverageChanged?: (listener: (event: {
    readonly missionId: string
    readonly changeSeq: number
    readonly projectedRejectionId?: string
  }) => void) => () => void
  /** Tile-worker failure; `code` is allow-listed by main and preload, never raw error text. */
  readonly onCoverageRendererFailed?: (
    listener: (failure: { readonly code: string }) => void,
  ) => () => void
  readonly onMissionArchiveProgress?: (
    listener: (progress: MissionArchiveProgress) => void,
  ) => () => void
  readonly onAppRuntimeTeardownRequested?: (listener: (input: {
    readonly requestId: string
    readonly reason: string
  }) => void) => () => void
  readonly acknowledgeAppRuntimeTeardown?: (input: {
    readonly requestId: string
    readonly ok: boolean
  }) => void
  /** Tells the main process the first screen mounted, so startup can reveal the window [DON-354]. */
  readonly signalRendererMounted?: () => void
  readonly archiveReview: ArchiveReviewBridge
  readonly missionStore: Omit<MissionStore, 'listBreadcrumbPositions' | 'cancelBreadcrumbQuery'> & BreadcrumbQueryTransport
  readonly layerCatalogStore: LayerCatalogStore
  readonly traccarHttpRequest: (
    input: ElectronTraccarHttpRequest,
  ) => Promise<ElectronTraccarHttpResponse>
  readonly traccarHttpCancel: (requestId: string) => Promise<boolean>
}

declare global {
  interface Window {
    readonly sartrackerElectron?: SarTrackerElectronBridge
  }
}
