import { folderPrefix } from './gpx-area-folders'
import type { GpxSourceState } from './gpx-source-state'
import type {
  GpxImportIssue,
  GpxMapProjectionPage,
  GpxTrackImport,
  MissionStore,
  GpxRestoreTarget,
  RetiredGpxPage,
  RetiredGpxStore,
  Outing,
  UpsertGpxTrackImportInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { writeGpxImportColorMetadata } from './gpx-style'
import {
  describeGpxMapCoverage,
  describeGpxMapRefreshFailure,
  describeListPageMapCoverage,
  describeGpxGaps,
  readGpxMapProjection,
} from './read-gpx-map-projection'

type GpxStoreBoundary = Partial<RetiredGpxStore> & {
  readonly listGpxAreaLinks?: MissionStore['listGpxAreaLinks']
  readonly saveGpxAreaLink?: MissionStore['saveGpxAreaLink']
  readonly listGpxImports: (missionId: string) => Promise<readonly GpxTrackImport[]>
  readonly listGpxImportPage?: (input: {
    readonly missionId: string
    readonly cursor?: string
    readonly limit?: number
  }) => Promise<{
    readonly entries: readonly GpxTrackImport[]
    readonly nextCursor: string | null
  }>
  readonly listGpxMapProjectionPage?: (input: {
    readonly selection?: string
    readonly missionId: string
    readonly cursor?: string
  }) => Promise<GpxMapProjectionPage>
  readonly upsertGpxImport: (input: UpsertGpxTrackImportInput) => Promise<GpxTrackImport>
  readonly updateGpxImportPresentation?: NonNullable<MissionStore['updateGpxImportPresentation']>
  readonly listGpxImportIssues?: (input: {
    readonly missionId: string
    readonly cursor?: string
    readonly limit?: number
  }) => Promise<{
    readonly entries: readonly GpxImportIssue[]
    readonly nextCursor: string | null
  }>
  /** The store refuses a change to a track that no longer shows the expected file [audit B5]. */
  readonly deleteGpxImport: MissionStore['deleteGpxImport']
  readonly listOutings?: (missionId: string) => Promise<readonly Outing[]>
  readonly assignGpxImportToOuting?: NonNullable<MissionStore['assignGpxImportToOuting']>
  readonly importGpxEvidencePaths?: (input: {
    readonly missionId: string
    readonly paths: readonly string[]
    readonly skipRetiredSources?: boolean
    readonly areaScan?: boolean
  }) => Promise<{
    readonly imports: readonly {
      readonly id: string
      readonly revision_sequence?: number
      /** The shared track this file left; its name, path or outing may have changed too. */
      readonly separated_from_import_id?: string
      readonly duplicate?: boolean
      readonly restored?: boolean
    }[]
    /** Watched paths whose bytes match their live import; nothing was written for them [DON-350]. */
    readonly unchanged?: readonly string[]
    readonly retiredCount?: number
    readonly retiredIssueCount?: number
    readonly failures?: readonly { readonly sourcePath: string; readonly reason: string }[]
    readonly dispatchDurationMs: number
  }>
}

/** A watched folder's GPX paths, bounded; omittedCount says how many were left out [DON-350] [M-40]. */
export type WatchedGpxDirectoryListing = {
  readonly paths: readonly string[]
  readonly omittedCount: number
}

type GpxWatchSourceBoundary = {
  readonly scanAreaTree?: (missionId: string, root: string) => Promise<{ paths: readonly string[]; warning?: string }>
  readonly listDirectoryFiles: (directoryPath: string) => Promise<readonly GpxImportFileInput[]>
  readonly listDirectoryPaths?: (directoryPath: string) => Promise<readonly string[]>
  /** Lists a watched folder without the 100-file Import Folder cap [DON-350] [M-40]. */
  readonly listWatchedDirectoryPaths?: (directoryPath: string) => Promise<WatchedGpxDirectoryListing>
}

/**
 * Watched folders saved per mission on this computer, so a watch survives a restart [DON-337].
 * Absent in the browser harness, where watches stay in memory as before.
 */
/** Saved watched folders for one mission, as the store returns them [DON-337]. */
export type GpxSavedWatches = {
  readonly pendingAreaRoot?: string
  readonly areaRoot?: string
  readonly paths: readonly string[]
  readonly warning: string | null
}

export type GpxWatchedFolderStoreBoundary = {
  readonly readGpxSources?: (mission: string, complete: boolean, version: string, scope: string, confirm?: string) => Promise<GpxSourceState & { version: string }>
  /** The mission's saved folders; `warning` says when they came from the backup copy. */
  readonly loadWatchedFolders: (missionId: string) => Promise<GpxSavedWatches>
  /** `backupWarning` says when the list saved but its backup copy did not. */
  readonly saveWatchedFolders: (missionId: string, paths: readonly string[], areaRoot?: string | null) => Promise<GpxWatchSaveResult>
}

export type GpxWatchSaveResult = {
  readonly backupWarning: string | null
}

export const FIRST_SCAN = 'First area scan pending. Files in subfolders may be missing.'

/** The store accepts at most this many paths per native import call. */
const NATIVE_IMPORT_CHUNK = 100
/** Matches MAX_WATCHED_GPX_LISTING_PATHS in electron/file-system.cjs. */
const WATCHED_LISTING_LIMIT = 1_000

export type GpxImportFileInput = {
  readonly sourcePath: string
  readonly fileName: string
  readonly contents: string
  readonly bytesBase64?: string
}

/** Store records carry imported_at, which tells a newly created track from an existing one [DON-319]. */
export type GpxImportResult = Pick<GpxTrackImport, 'id'> & {
  readonly duplicate?: boolean
  readonly restored?: boolean
  readonly imported_at?: string
  readonly positionGapCount?: number
  readonly metadata_json?: string | null
}

type PathImportSource = { readonly skipRetiredSources: boolean; readonly areaToken?: number }

/** A deliberate reimport can bring a retired track back [DON-309]. */
const DELIBERATE_IMPORT: PathImportSource = { skipRetiredSources: false }
/** A watched-folder scan meets retired files every pass; they are skipped, not failures. */
const WATCHED_FOLDER_SCAN: PathImportSource = { skipRetiredSources: true }

export type GpxImportOperationOutcome = 'imported' | 'empty' | 'refused' | 'stale' | 'failed'

export type GpxImportOperationFailure = {
  readonly fileName: string
  readonly reason: string
}

export type GpxImportOperationResult = {
  readonly areaIncomplete?: boolean
  readonly mapRetry?: 'refreshed' | 'failed' | 'pending'
  readonly unchangedCount?: number
  readonly retiredCount?: number
  readonly retiredIssueCount?: number
  readonly outcome: GpxImportOperationOutcome
  readonly imports: readonly GpxImportResult[]
  readonly failures?: readonly GpxImportOperationFailure[]
}

/** A resumed-watch line, or a problem that leaves folders unwatched after a restart [DON-337]. */
export type GpxWatchNotice = {
  readonly tone: 'resumed' | 'problem'
  readonly message: string
}

export type GpxRuntimeState = GpxSourceState & {
  readonly activeMissionId: string | null
  readonly imports: readonly GpxTrackImport[]
  readonly outings: readonly Outing[]
  readonly watchedDirectories: readonly string[]
  readonly pendingAreaRoot?: string | null
  readonly areaRoot?: string | null
  readonly areaScanWarning?: string | null
  /** Plain words about saved watches resumed after a restart; null when none were resumed [DON-337]. */
  readonly watchNotice: GpxWatchNotice | null
  /** Saved watches were restored and have not been scanned yet; the bridge scans them once [DON-337]. */
  readonly watchResumePending: boolean
  readonly importIssues: readonly GpxImportIssue[]
  /** Every active import the map draws, thinned by the store to one mission-wide budget [DON-350] [M-87]. */
  readonly mapImports: readonly GpxTrackImport[]
  /** Active imports in the mission, drawn or not. */
  readonly mapImportTotal: number
  readonly mapFiltered?: number
  readonly omittedTracks?: readonly string[]
  readonly omittedDays?: readonly string[]
  /** Page-only and stale counts must never stand in for the mission total. */
  readonly mapCountScope?: 'mission' | 'page' | 'pending' | 'stale'
  /** Operator words when the map does not show every imported track, or could not be refreshed. */
  readonly mapCoverageNotice: string | null
  /** One bounded projection window; additional imports are never silently implied absent. */
  readonly importPageNumber: number
  readonly hasMoreImports: boolean
  readonly loadingMoreImports: boolean
  readonly hasMoreImportIssues: boolean
  readonly loading: boolean
  readonly importing: boolean
  readonly error: string | null
}

type StartGpxRuntimeDependencies = {
  readonly gpxStore: GpxStoreBoundary
  readonly watchSource?: GpxWatchSourceBoundary
  readonly watchedFolderStore?: GpxWatchedFolderStoreBoundary
  readonly applyRuntime: (runtime: GpxRuntimeState) => void
}

export type GpxRuntimeController = {
  readonly areaLinks?: Pick<MissionStore, 'listGpxAreaLinks' | 'saveGpxAreaLink'>
  readonly selectTracks?: (missionId: string, ids: readonly string[], days: readonly string[], copies?: readonly string[]) => Promise<void>
  readonly retiredTracks: {
    readonly list: (missionId: string, cursor?: string) => Promise<RetiredGpxPage>
    readonly restore: (target: GpxRestoreTarget) => Promise<void>
  } | null
  readonly refreshMission: (missionId: string | null) => Promise<void>
  readonly loadNextImports: () => Promise<void>
  readonly returnToFirstImports: () => Promise<void>
  readonly importFiles: (files: readonly GpxImportFileInput[]) => Promise<GpxImportOperationResult>
  readonly importPaths: (paths: readonly string[]) => Promise<GpxImportOperationResult>
  readonly updateImportColor: (selected: GpxTrackImport, color: string) => Promise<GpxTrackImport | null>
  readonly addWatchedDirectory: (directoryPath: string) => Promise<GpxImportOperationResult>
  readonly setAreaRoot?: (root: string | null) => Promise<void>
  readonly removeWatchedDirectory: (directoryPath: string) => void
  /** Reports each folder's import result before the next folder is scanned. */
  readonly rescanWatchedDirectories: (
    onFolderImported?: (result: GpxImportOperationResult) => void,
    trigger?: 'manual' | 'automatic',
    confirm?: string,
  ) => Promise<GpxImportOperationResult>
  /** Scans watches restored after a restart once, so new files import straight away [DON-337]. */
  readonly resumeWatchedDirectories: () => Promise<GpxImportOperationResult>
  readonly deleteImport: (selected: GpxTrackImport) => Promise<boolean>
  readonly assignImportToOuting: (selected: GpxTrackImport, outingId: string, assignedBy?: string | null) => Promise<GpxTrackImport | null>
}

const GPX_RENDERER_PAGE_LIMIT = 25

const EMPTY_RUNTIME: GpxRuntimeState = {
  activeMissionId: null,
  imports: [],
  outings: [],
  watchedDirectories: [],
  watchNotice: null,
  watchResumePending: false,
  importIssues: [],
  mapImports: [],
  mapImportTotal: 0,
  mapCoverageNotice: null,
  importPageNumber: 1,
  hasMoreImports: false,
  loadingMoreImports: false,
  hasMoreImportIssues: false,
  loading: false,
  importing: false,
  error: null,
}

export async function startGpxRuntime(
  dependencies: StartGpxRuntimeDependencies,
): Promise<GpxRuntimeController> {
  let state: GpxRuntimeState = EMPTY_RUNTIME
  let refreshToken = 0
  let missionGeneration = 0
  let areaGeneration = 0
  // A change of scope invalidates results but cannot interrupt a drive read.
  let readingArea = false
  let sourceVersion = ''
  let sourceRequest = 0
  let awaitingSources = false
  let checking: Promise<boolean> | undefined
  let sourceNotice: string | null = null
  let sourceError = ''
  let pendingArea: { root: string | null; missionToken: number } | null = null
  // Saves wait for the mission's saved watches to be restored, and run one at
  // a time, each writing that mission's list as it stands then, even after the
  // operator moved to another mission. The mission guard only keeps a stale
  // result off the screen [DON-337].
  let watchRestoration: Promise<void> = Promise.resolve()
  let watchSaves: Promise<void> = Promise.resolve()
  const watchListByMission = new Map<string, readonly string[]>()
  /** Each mission's latest queued save; reopening that mission waits for it. */
  const latestSaveByMission = new Map<string, Promise<void>>()
  /** Missions whose latest save failed, with the warning to show for them. */
  const watchSaveFailures = new Map<string, string>()
  /** Missions whose list saved but whose backup copy did not, with the warning. */
  const watchBackupWarnings = new Map<string, string>()
  let importPublication = 0
  let importErrorRevision = 0
  let nextImportCursor: string | null = null
  let mapRefreshToken = 0
  let selection: string | undefined
  /**
   * Colours and outings saved while a map read may already hold older ones. Each read merges the
   * entries newer than its start, so a save never restarts the read and never loses to it [DON-350].
   */
  let presentationSequence = 0
  const savedPresentations = new Map<string, SavedPresentation>()

  publishRuntime()

  const { listRetiredGpxPage, restoreGpxImport } = dependencies.gpxStore
  const controller: GpxRuntimeController = {
    ...(dependencies.gpxStore.listGpxAreaLinks && dependencies.gpxStore.saveGpxAreaLink ? { areaLinks: {
      listGpxAreaLinks: dependencies.gpxStore.listGpxAreaLinks, saveGpxAreaLink: dependencies.gpxStore.saveGpxAreaLink,
    } } : {}),
    selectTracks: async (missionId, ids, days, copies = state.savedCopies ?? []) => {
      if (state.activeMissionId !== missionId) return
      const saved = new Set(copies)
      const omitted = new Set([...ids, ...(state.missingGpxIds ?? []).filter(id => !saved.has(id))])
      const next = omitted.size || days.length ? JSON.stringify({ ids: [...omitted], days }) : undefined
      if (!awaitingSources && state.mapCountScope !== 'stale' && next === selection && copies === state.savedCopies && (state.omittedTracks === ids ||
        JSON.stringify(ids) === JSON.stringify(state.omittedTracks))) return
      selection = next
      const generation = missionGeneration
      // Withdraw exclusions immediately. Never add anything until a current projection succeeds.
      const mapImports = state.mapImports.filter(row => !omitted.has(row.id) && !(row.outing_id && days.includes(row.outing_id)))
      state = { ...state, savedCopies: copies, omittedTracks: ids, omittedDays: days, mapCountScope: 'pending',
        mapImports, mapFiltered: (state.mapFiltered ?? 0) + state.mapImports.length - mapImports.length,
        mapCoverageNotice: 'Updating GPX selection. Some tracks may be missing.' }
      publishRuntime()
      await refreshMap(missionId, () => generation === missionGeneration, true)
    },
    retiredTracks: listRetiredGpxPage === undefined || restoreGpxImport === undefined ? null : {
      list: async (missionId, cursor) => {
        if (missionId !== state.activeMissionId) throw new Error('The active mission changed. Reopen Retired tracks.')
        return listRetiredGpxPage({ missionId, limit: GPX_RENDERER_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) })
      },
      restore: async (target) => {
        const generation = missionGeneration
        if (target.mission_id !== state.activeMissionId) throw new Error('The active mission changed. Reopen Retired tracks.')
        await restoreGpxImport(target)
        if (generation !== missionGeneration || target.mission_id !== state.activeMissionId) return
        importPublication += 1
        await controller.refreshMission(target.mission_id)
      },
    },
    refreshMission: async (missionId: string | null) => {
      const token = ++refreshToken
      const publication = importPublication
      const errorRevision = importErrorRevision
      const previousMissionId = state.activeMissionId
      if (missionId !== previousMissionId) {
        selection = undefined
        state = { ...state, omittedTracks: [], omittedDays: [], mapFiltered: 0, savedCopies: [], unconfirmedGpxFolders: [] }
        missionGeneration += 1
        sourceRequest++
        checking = undefined
        awaitingSources = false
        sourceVersion = ''
        sourceNotice = null
        sourceError = ''
        areaGeneration += 1
        savedPresentations.clear()
      }
      state = {
        ...state,
        activeMissionId: missionId,
        ...(missionId === previousMissionId ? {} : { gpxSources: undefined, unverifiedGpxCount: 0,
          missingGpxIds: [], returnedRetiredGpxIds: [], gpxSourceWarning: null, pendingGpxMove: null }),
        imports: missionId === previousMissionId ? state.imports : [],
        outings: missionId === previousMissionId ? state.outings : [],
        watchedDirectories: missionId === previousMissionId ? state.watchedDirectories : [],
        pendingAreaRoot: missionId === previousMissionId ? state.pendingAreaRoot ?? null : null,
        areaRoot: missionId === previousMissionId ? state.areaRoot ?? null : null,
        areaScanWarning: missionId === previousMissionId ? state.areaScanWarning ?? null : null,
        watchNotice: missionId === previousMissionId ? state.watchNotice : null,
        watchResumePending: missionId === previousMissionId ? state.watchResumePending : false,
        importIssues: missionId === previousMissionId ? state.importIssues : [],
        mapImports: missionId === previousMissionId ? state.mapImports : [],
        mapImportTotal: missionId === previousMissionId ? state.mapImportTotal : 0,
        mapCountScope: missionId === null ? 'page' : 'pending',
        mapCoverageNotice: missionId === previousMissionId ? state.mapCoverageNotice : null,
        importPageNumber: missionId === previousMissionId ? state.importPageNumber : 1,
        hasMoreImports: missionId === previousMissionId ? state.hasMoreImports : false,
        loadingMoreImports: false,
        hasMoreImportIssues: missionId === previousMissionId ? state.hasMoreImportIssues : false,
        loading: missionId !== null,
        importing: missionId === previousMissionId ? state.importing : false,
        error: null,
      }
      publishRuntime()

      if (missionId === null) {
        nextImportCursor = null
        mapRefreshToken += 1
        state = {
          ...state,
          imports: [],
          outings: [],
          watchedDirectories: [],
          watchNotice: null,
          watchResumePending: false,
          importIssues: [],
          mapImports: [],
          mapImportTotal: 0,
          mapCoverageNotice: null,
          importPageNumber: 1,
          hasMoreImports: false,
          loadingMoreImports: false,
          hasMoreImportIssues: false,
          loading: false,
        }
        publishRuntime()
        return
      }

      const savedWatches = missionId !== previousMissionId
        ? restoreSavedWatches(missionId, missionGeneration, latestSaveByMission.get(missionId) ?? Promise.resolve())
        : Promise.resolve()
      if (missionId !== previousMissionId) watchRestoration = savedWatches
      try {
        const [importPage, outings, issuePage] = await Promise.all([
          readGpxImportProjectionPage(
            missionId,
            undefined,
            () => token === refreshToken && state.activeMissionId === missionId,
          ),
          dependencies.gpxStore.listOutings?.(missionId) ?? Promise.resolve([]),
          dependencies.gpxStore.listGpxImportIssues?.({ missionId, limit: 100 })
            ?? Promise.resolve({ entries: [], nextCursor: null }),
        ])
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }
        if (publication === importPublication) nextImportCursor = importPage.nextCursor

        state = {
          ...state,
          activeMissionId: missionId,
          imports: publication === importPublication ? importPage.entries : state.imports,
          importPageNumber: publication === importPublication ? 1 : state.importPageNumber,
          hasMoreImports: publication === importPublication ? importPage.nextCursor !== null : state.hasMoreImports,
          loadingMoreImports: false,
          outings,
          importIssues: publication === importPublication ? issuePage.entries : state.importIssues,
          hasMoreImportIssues: publication === importPublication ? issuePage.nextCursor !== null : state.hasMoreImportIssues,
          loading: false,
          error: publication === importPublication && errorRevision === importErrorRevision
            ? describeImportIssues(issuePage.entries.length, issuePage.nextCursor)
            : state.error,
        }
        publishRuntime()
      } catch (error) {
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }

        if (publication === importPublication) nextImportCursor = null
        state = {
          ...state,
          imports: publication === importPublication ? [] : state.imports,
          importPageNumber: publication === importPublication ? 1 : state.importPageNumber,
          hasMoreImports: publication === importPublication ? false : state.hasMoreImports,
          loadingMoreImports: false,
          outings: [],
          importIssues: publication === importPublication ? [] : state.importIssues,
          hasMoreImportIssues: publication === importPublication ? false : state.hasMoreImportIssues,
          loading: false,
          error: appendErrorMessage(state.error, toErrorMessage(error)),
        }
        publishRuntime()
      }
      const before = mapRefreshToken
      if (!checking || !sourceVersion) await refreshSources()
      if (token !== refreshToken || state.activeMissionId !== missionId) return
      if (before === mapRefreshToken) await refreshMap(missionId, () => token === refreshToken && state.activeMissionId === missionId)
      await savedWatches
    },
    loadNextImports: async () => {
      if (state.activeMissionId === null || nextImportCursor === null || state.loadingMoreImports) return
      await loadImportPage(nextImportCursor, state.importPageNumber + 1)
    },
    returnToFirstImports: async () => {
      if (state.activeMissionId === null || state.importPageNumber === 1 || state.loadingMoreImports) return
      await loadImportPage(undefined, 1)
    },
    importFiles: async (files: readonly GpxImportFileInput[]) => {
      return await importFilesIntoRuntime(files)
    },
    importPaths: async (paths) => await importPathsIntoRuntime(paths),
    updateImportColor: async (selected, color) => {
      const missionId = selected.mission_id
      const missionToken = missionGeneration
      const updatedImport = await changeListedTrack(missionId, missionToken, async () => {
        const existing = selectedTrack(selected)
        if (dependencies.gpxStore.updateGpxImportPresentation === undefined) {
          throw new Error('This runtime cannot safely change GPX colours.')
        }
        return dependencies.gpxStore.updateGpxImportPresentation({
          id: existing.id,
          mission_id: missionId,
          metadata_json: writeGpxImportColorMetadata(existing.metadata_json, color),
          expected_source_path: selected.source_path,
          expected_revision_sequence: existing.revision_sequence,
        })
      })
      if (missionToken !== missionGeneration || !state.imports.some((entry) => matchesSelection(entry, selected))) return updatedImport
      state = {
        ...state,
        imports: state.imports.map((entry) =>
          entry.id === updatedImport.id ? updatedImport : entry,
        ),
        // The map keeps its thinned geometry; only the presentation changes.
        mapImports: state.mapImports.map((entry) =>
          matchesSelection(entry, selected) ? { ...entry, metadata_json: updatedImport.metadata_json } : entry,
        ),
        // A saved colour says nothing about an earlier import error, so that error stays [DON-473].
      }
      publishRuntime()
      recordSavedPresentation(missionId, missionToken, selected, updatedImport)
      return updatedImport
    },
    setAreaRoot: async (root) => {
      const missionId = state.activeMissionId
      const token = missionGeneration
      const store = dependencies.watchedFolderStore
      const paths = state.watchedDirectories
      if (!missionId || !store || !dependencies.watchSource?.scanAreaTree) throw new Error('GPX area scanning is unavailable.')
      if (root && paths.some(path => path.startsWith(folderPrefix(root)))) {
        throw new Error('Stop the separate watch on the subfolder first. Saved tracks stay.')
      }
      const isCurrent = () => token === missionGeneration && paths === state.watchedDirectories
      const restoration = watchRestoration
      if (pendingArea?.missionToken === token) throw new Error('Wait for the area watch change to finish.')
      const request = { root, missionToken: token }
      pendingArea = request
      const save = watchSaves.then(async () => {
        await restoration
        if (!isCurrent() || (root && (!paths.includes(root) || state.areaRoot))) {
          throw new Error('Mission or folders changed. Preview again.')
        }
        const { backupWarning } = await store.saveWatchedFolders(missionId, paths, root)
        if (token !== missionGeneration || pendingArea !== request || (root && !state.watchedDirectories.includes(root))) {
          throw new Error('Mission or folder changed during save. Check the watch on reopening.')
        }
        areaGeneration++
        state = { ...state, areaRoot: root, pendingAreaRoot: null, areaScanWarning: root ? FIRST_SCAN : null,
          watchResumePending: root !== null || state.watchResumePending,
          ...(backupWarning ? { watchNotice: { tone: 'problem' as const, message: describeBackupWarning(backupWarning) } } : {}) }
        publishRuntime()
        await refreshSources()
      }).finally(() => { if (pendingArea === request) pendingArea = null })
      // Reopening waits for the write. A failure goes back to the initiating panel.
      watchSaves = save.catch(() => undefined)
      latestSaveByMission.set(missionId, watchSaves)
      return save
    },
    addWatchedDirectory: async (directoryPath: string) => {
      const normalizedPath = directoryPath.trim()
      const coveringRoot = state.areaRoot || (pendingArea?.missionToken === missionGeneration && pendingArea.root)
      if (coveringRoot && normalizedPath.startsWith(folderPrefix(coveringRoot))) {
        throw new Error('Folder already included. Use Rescan Watches.')
      }
      if (normalizedPath === state.areaRoot) return controller.rescanWatchedDirectories()
      if (
        normalizedPath === '' ||
        dependencies.watchSource === undefined
      ) {
        return operationResult('empty')
      }

      const missionId = state.activeMissionId
      const missionToken = missionGeneration
      if (!state.watchedDirectories.includes(normalizedPath)) {
        state = {
          ...state,
          watchedDirectories: [...state.watchedDirectories, normalizedPath],
        }
        publishRuntime()
        if (missionId !== null) {
          watchListByMission.set(missionId, state.watchedDirectories)
          await saveWatches(missionId, missionToken, 'added')
        }
      } else if (missionId !== null && watchSaveFailures.has(missionId)) {
        // Choosing a watched folder again retries the save the warning asked for.
        await saveWatches(missionId, missionToken, 'added')
      }

      if (canListWatchedPaths()) {
        let listing: WatchedGpxDirectoryListing
        try {
          listing = await listWatchedPaths(normalizedPath)
        } catch (error) {
          if (missionId === null || missionToken !== missionGeneration || state.activeMissionId !== missionId) {
            return operationResult('stale')
          }
          const failure = { fileName: normalizedPath, reason: toErrorMessage(error) }
          state = { ...state, error: appendErrorMessage(state.error, describeWatchedFolderFailure(failure)) }
          publishRuntime()
          return operationResult('failed', [], [failure])
        }
        if (missionId === null || missionToken !== missionGeneration || state.activeMissionId !== missionId) {
          return operationResult('stale')
        }
        try {
          const result = await importPathsIntoRuntime(listing.paths, missionId, missionToken, WATCHED_FOLDER_SCAN)
          if (missionGeneration === missionToken && result.outcome !== 'refused' && result.outcome !== 'stale') {
            await refreshSources(state.watchedDirectories.length === 1 && listing.omittedCount === 0 &&
              !result.failures?.length && !result.retiredIssueCount && result.outcome !== 'failed')
          }
          return result
        } finally {
          // Files beyond the listing cap were never sent, whatever happened to the ones that were [coordinator 1].
          publishScanNotices([describeOmittedWatchedFiles(normalizedPath, listing.omittedCount)], missionId, missionToken)
        }
      }
      const files = await dependencies.watchSource.listDirectoryFiles(normalizedPath)
      if (missionId === null || missionToken !== missionGeneration || state.activeMissionId !== missionId) {
        return operationResult('stale')
      }
      return await importFilesIntoRuntime(files, missionId, missionToken, WATCHED_FOLDER_SCAN)
    },
    removeWatchedDirectory: (directoryPath: string) => {
      const normalizedPath = directoryPath.trim()
      if (normalizedPath === '') {
        return
      }

      const removingArea = state.areaRoot === normalizedPath
      if (pendingArea?.missionToken === missionGeneration && pendingArea.root === normalizedPath) pendingArea = null
      if (removingArea) areaGeneration++
      state = {
        ...state,
        ...(removingArea || state.pendingAreaRoot === normalizedPath ? { areaRoot: null, pendingAreaRoot: null, areaScanWarning: null } : {}),
        watchedDirectories: state.watchedDirectories.filter((path) => path !== normalizedPath),
      }
      publishRuntime()
      const missionId = state.activeMissionId
      if (missionId !== null) {
        watchListByMission.set(missionId, state.watchedDirectories)
        void saveWatches(missionId, missionGeneration, 'removed').then(() => refreshSources())
      }
    },
    resumeWatchedDirectories: async () => {
      if (!state.watchResumePending) return operationResult('empty')
      state = { ...state, watchResumePending: false }
      publishRuntime()
      return await controller.rescanWatchedDirectories()
    },
    rescanWatchedDirectories: async (onFolderImported, trigger = 'automatic', confirm) => {
      if (state.importing || (readingArea && state.areaRoot)) {
        return operationResult('refused')
      }
      const retryMap = trigger === 'manual' && (state.mapCountScope === 'stale' || !!sourceError)
      const initialMapRead = mapRefreshToken
      const watchSource = dependencies.watchSource
      if (!retryMap && (watchSource === undefined || state.watchedDirectories.length === 0)) {
        return operationResult('empty')
      }

      const missionId = state.activeMissionId
      const missionToken = missionGeneration
      if (missionId === null) return operationResult('stale')
      const imported: GpxImportResult[] = []
      let unchangedCount = 0
      let retiredCount = 0
      let retiredIssueCount = 0
      const failures: GpxImportOperationFailure[] = []
      // A folder that cannot be opened is named as a folder, not counted as a GPX file [DON-337].
      const folderFailures: string[] = []
      const folderFailureNotices: string[] = []
      let areaIncomplete = false
      let hadFailure = false
      const areaToken = areaGeneration
      const watched = state.watchedDirectories
      // Published after every folder, so a later folder's import cannot clear an earlier warning.
      const omissions: (string | null)[] = []
      // One folder that cannot be listed or imported must not stop the others [DON-350] [M-40].
      for (const directoryPath of state.watchedDirectories) {
        if (watchSource === undefined) break
        const tree = directoryPath === state.areaRoot
        if (areaToken !== areaGeneration) return operationResult('stale', imported, failures)
        // A preceding flat folder may have yielded to another rescan.
        if (tree && readingArea) return operationResult('refused', imported, failures)
        try {
          let result: GpxImportOperationResult
          if (tree) {
            if (!watchSource.scanAreaTree) throw new Error('GPX area scanning is unavailable.')
            readingArea = true
            const listing = await watchSource.scanAreaTree(missionId, directoryPath)
            if (areaToken !== areaGeneration) return operationResult('stale', imported, failures)
            if (listing.warning) areaIncomplete = true
            result = await importPathsIntoRuntime(listing.paths, missionId, missionToken, { skipRetiredSources: true, areaToken })
            if (areaToken !== areaGeneration) return operationResult('stale', imported, failures)
            const warning = listing.warning ?? (result.outcome === 'refused' ? 'GPX import busy. Rescan when finished.' : result.outcome === 'failed' || result.failures?.length
              ? 'Area scan incomplete. Check GPX errors and rescan.' : null)
            if (state.areaScanWarning !== warning) {
              state = { ...state, areaScanWarning: warning }
              publishRuntime()
            }
          } else if (canListWatchedPaths()) {
            const listing = await listWatchedPaths(directoryPath)
            if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return operationResult('stale', imported, failures)
            // Recorded before the import, so a failed import cannot drop the over-limit warning.
            omissions.push(describeOmittedWatchedFiles(directoryPath, listing.omittedCount))
            result = await importPathsIntoRuntime(listing.paths, missionId, missionToken, WATCHED_FOLDER_SCAN)
          } else {
            const files = await watchSource.listDirectoryFiles(directoryPath)
            if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return operationResult('stale', imported, failures)
            result = await importFilesIntoRuntime(files, missionId, missionToken, WATCHED_FOLDER_SCAN)
          }
          imported.push(...result.imports)
          unchangedCount += result.unchangedCount ?? 0
          retiredCount += result.retiredCount ?? 0
          retiredIssueCount += result.retiredIssueCount ?? 0
          if (result.failures !== undefined) failures.push(...result.failures)
          hadFailure ||= result.outcome === 'failed'
          if (result.outcome === 'refused' || result.outcome === 'stale') {
            return operationResult(result.outcome, imported, failures)
          }
          if (result.imports.length > 0) onFolderImported?.(result)
        } catch (error) {
          if (missionToken !== missionGeneration || state.activeMissionId !== missionId) {
            return operationResult('stale', imported, failures)
          }
          if (tree) {
            if (areaToken !== areaGeneration) return operationResult('stale', imported, failures)
            areaIncomplete = true
            state = { ...state, areaScanWarning: 'Area scan incomplete. ' + describeWatchError(error) + '. Check the drive and rescan.' }
            publishRuntime()
            continue
          }
          // Returned with the file failures; described as a folder, not as a GPX file [DON-337].
          failures.push({ fileName: directoryPath, reason: toErrorMessage(error) })
          folderFailures.push(directoryPath)
          folderFailureNotices.push(describeUnopenableWatchedFolder(directoryPath, error))
          hadFailure = true
        } finally {
          if (tree) readingArea = false
        }
      }

      if (missionToken !== missionGeneration || areaToken !== areaGeneration || watched !== state.watchedDirectories) {
        return operationResult('stale', imported, failures)
      }
      // With no watches, an explicit retry can still repair the saved status mirror.
      const complete = (watched.length > 0 || (retryMap && !!sourceError)) && !areaIncomplete && !hadFailure && !failures.length &&
        !retiredIssueCount && !omissions.some(Boolean)
      if (complete || imported.length) {
        if (!await refreshSources(complete, complete ? confirm : undefined) || state.unconfirmedGpxFolders?.length) areaIncomplete = true
        if (missionToken !== missionGeneration || areaToken !== areaGeneration) return operationResult('stale', imported, failures)
      }
      publishScanNotices(
        [
          fileFailuresOf(failures, folderFailures).length > 0
            ? describeOperationFailures(fileFailuresOf(failures, folderFailures))
            : null,
          ...folderFailureNotices,
          ...omissions,
        ],
        missionId,
        missionToken,
      )
      const receipt = operationResult(
        imported.length > 0 ? 'imported' : hadFailure || areaIncomplete ? 'failed' : 'empty',
        imported,
        failures,
        unchangedCount,
        retiredCount,
        retiredIssueCount,
      )
      const result = areaIncomplete ? { ...receipt, areaIncomplete: true } : receipt
      if (retryMap && sourceError) return { ...result, mapRetry: 'failed' }
      if (!retryMap) return trigger === 'manual' && state.mapCountScope === 'stale'
        ? { ...result, mapRetry: 'failed' } : result
      const isCurrent = () => missionToken === missionGeneration && state.activeMissionId === missionId
      if (!isCurrent()) return operationResult('stale')
      // Changed files already trigger a read. Retry only on request, once for the whole scan.
      if (mapRefreshToken === initialMapRead && state.mapCountScope !== 'pending') {
        state = { ...state, mapCountScope: 'pending' }
        publishRuntime()
        await refreshMap(missionId, isCurrent)
      }
      if (!isCurrent()) return operationResult('stale')
      return { ...result, mapRetry: state.mapCountScope === 'mission' ? 'refreshed'
        : state.mapCountScope === 'pending' ? 'pending' : 'failed' }
    },
    deleteImport: async (selected) => {
      const { id: importId, mission_id: missionId } = selected
      const missionToken = missionGeneration
      const didDelete = await changeListedTrack(missionId, missionToken, () =>
        dependencies.gpxStore.deleteGpxImport(importId, selected.source_path, selectedTrack(selected).revision_sequence))
      if (!didDelete) {
        return false
      }

      if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return true

      importPublication += 1
      state = {
        ...state,
        imports: state.imports.filter((entry) => entry.id !== importId),
        mapImports: state.mapImports.filter((entry) => entry.id !== importId),
        mapCountScope: 'pending',
        loadingMoreImports: false,
      }
      publishRuntime()
      await refreshMap(missionId, () => missionToken === missionGeneration && state.activeMissionId === missionId)
      if (missionToken === missionGeneration) await refreshSources()
      return true
    },
    assignImportToOuting: async (selected, outingId, assignedBy) => {
      const missionId = selected.mission_id
      const token = refreshToken
      const missionToken = missionGeneration
      const assignOuting = dependencies.gpxStore.assignGpxImportToOuting
      if (assignOuting === undefined) return null
      const updated = await changeListedTrack(missionId, missionToken, () => assignOuting({
        import_id: selected.id,
        outing_id: outingId,
        expected_source_path: selected.source_path,
        expected_revision_sequence: selectedTrack(selected).revision_sequence,
        ...(assignedBy === undefined ? {} : { assigned_by: assignedBy }),
      }))
      if (!state.imports.some((entry) => matchesSelection(entry, selected))) return updated
      recordSavedPresentation(missionId, missionToken, selected, updated)
      if (token !== refreshToken || state.activeMissionId !== missionId) return updated
      const source = state.gpxSources?.[selected.id]
      if (source) state = { ...state, gpxSources: { ...state.gpxSources, [selected.id]: {
        ...source, outingId: updated.outing_id ?? null, revision: updated.revision_sequence ?? source.revision,
      } } }
      state = {
        ...state,
        imports: state.imports.map((entry) => entry.id === updated.id ? updated : entry),
        mapImports: state.mapImports.flatMap(entry =>
          !matchesSelection(entry, selected) ? [entry]
            : updated.outing_id && state.omittedDays?.includes(updated.outing_id)
              ? [] : [{ ...entry, ...presentationOf(updated) }]),
        ...(selection ? { mapCountScope: 'pending' as const } : {}),
      }
      publishRuntime()
      if (selection && missionGeneration === missionToken) await refreshMap(missionId, () => missionGeneration === missionToken)
      return updated
    },
  }
  return controller

  /** A source check never changes layer preferences, retired evidence, or track geometry. */
  async function refreshSources(complete = false, confirm?: string): Promise<boolean> {
    // Let disk observations commit before another source check reads their mirror.
    const generation = missionGeneration
    while (checking && (complete || sourceVersion)) {
      await checking
      if (generation !== missionGeneration) return false
    }
    const request = readSources(complete, confirm)
    if (!complete) return request
    checking = request
    try { return await request } finally { if (checking === request) checking = undefined }
  }

  async function readSources(complete: boolean, confirm?: string): Promise<boolean> {
    const read = dependencies.watchedFolderStore?.readGpxSources
    const mission = state.activeMissionId
    if (!mission || !read) return true
    // The local snapshot may finish before a slow first scan, never supersede it.
    const opening = !complete && !sourceVersion
    const token = opening ? missionGeneration : ++sourceRequest
    const current = () => opening ? token === missionGeneration && !sourceVersion : token === sourceRequest
    const readFrom = presentationSequence
    try {
      const { version, ...next } = await read(mission, complete, sourceVersion,
        JSON.stringify([state.watchedDirectories, state.areaRoot ?? null]), ...(confirm ? [confirm] : []))
      if (!current()) return false
      if (next.sourceReadError) {
        sourceVersion = ''
        sourceNotice = null
        state = { ...state, gpxSources: undefined, pendingGpxMove: next.pendingGpxMove ?? null }
        throw new Error(next.sourceReadError)
      }
      if (version === sourceVersion && (!complete || !sourceError)) return true
      if (complete) sourceError = ''
      if (version !== sourceVersion) sourceNotice = next.gpxSourceWarning ?? null
      sourceVersion = version
      // An assignment may have committed between the native snapshot and its delivery.
      if (next.gpxSources && readFrom !== presentationSequence) {
        const records = { ...next.gpxSources }
        for (const [id, row] of Object.entries(records)) {
          const current = state.gpxSources?.[id]
          if (current && current.revision > row.revision && current.canonicalPath === row.canonicalPath) {
            records[id] = { ...row, revision: current.revision, outingId: current.outingId }
          }
        }
        next.gpxSources = records
      }
      if (next.missingGpxIds && state.savedCopies?.length) {
        const missing = new Set(next.missingGpxIds)
        state = { ...state, savedCopies: state.savedCopies.filter(id => missing.has(id)) }
      }
      state = { ...state, ...next, gpxSourceWarning: sourceError ? sourceError + (sourceNotice ?? '') : sourceNotice }
    } catch (error) {
      if (!current()) return false
      const reason = describeWatchError(error)
      sourceError = 'GPX source status uncertain. ' + reason + (reason.includes('newer release') ? ' '
        : state.watchedDirectories.length ? ' Rescan watches. ' : ' Retry GPX map. ')
      state = { ...state, gpxSourceWarning: sourceError + (sourceNotice ?? '') }
      if (awaitingSources) await refreshMap(mission, current)
      publishRuntime()
      return false
    }
    await controller.selectTracks!(mission, state.omittedTracks ?? [], state.omittedDays ?? [])
    if (opening ? token === missionGeneration : token === sourceRequest) publishRuntime()
    return true
  }

  /** Never substitute a newer row for the one that supplied the operator's controls. */
  function selectedTrack(selected: GpxTrackImport) {
    const current = state.imports.find((entry) => matchesSelection(entry, selected))
    if (state.activeMissionId !== selected.mission_id || current?.revision_sequence === undefined) {
      throw new Error('Nothing was changed. Check the latest GPX track on the map and in the list, then choose again.')
    }
    return { ...current, revision_sequence: current.revision_sequence }
  }

  /**
   * Restores the watches saved for a mission when it opens. Never throws: a
   * failure becomes a warning that no folders are being watched [DON-337].
   */
  async function restoreSavedWatches(missionId: string, missionToken: number, earlierSaves: Promise<void>): Promise<void> {
    const store = dependencies.watchedFolderStore
    if (store === undefined || dependencies.watchSource === undefined) return
    // This mission's saves queued before the switch finish first, so the load
    // sees them. Another mission's slow save never holds this one up.
    await earlierSaves
    let saved: readonly string[]
    let pendingAreaRoot: string | undefined
    let areaRoot: string | null
    let loadWarning: string | null
    try {
      const loaded = await store.loadWatchedFolders(missionId)
      saved = loaded.paths
      pendingAreaRoot = loaded.pendingAreaRoot
      areaRoot = loaded.areaRoot ?? null
      loadWarning = loaded.warning
    } catch (error) {
      if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return
      state = {
        ...state,
        watchNotice: {
          tone: 'problem',
          message: `Watched folders saved for this mission could not be loaded, so none are being watched: ${describeWatchError(error)}. Add them again with Watch Folder.`,
        },
      }
      publishRuntime()
      return
    }
    // Folders added while the list loaded, or kept after a failed save, stay.
    const unsaved = watchListByMission.get(missionId) ?? []
    const watchedDirectories = [...saved, ...unsaved.filter((path) => !saved.includes(path))]
    watchListByMission.set(missionId, watchedDirectories)
    if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return
    const saveProblems = [watchSaveFailures.get(missionId), watchBackupWarnings.get(missionId)]
      .filter((message): message is string => message !== undefined)
    const saveFailure = saveProblems.length === 0 ? null : saveProblems.join(' ')
    if (saved.length === 0) {
      if (saveFailure === null && watchedDirectories.length === state.watchedDirectories.length) return
      state = {
        ...state,
        watchedDirectories,
        ...(saveFailure !== null ? { watchNotice: { tone: 'problem' as const, message: saveFailure } } : {}),
      }
      publishRuntime()
      return
    }
    state = {
      ...state,
      watchedDirectories,
      areaRoot,
      pendingAreaRoot: pendingAreaRoot ?? null,
      areaScanWarning: pendingAreaRoot ? 'Backup recovered. Subfolders are off. Review in Manage area folders: ' + pendingAreaRoot : areaRoot ? FIRST_SCAN : null,
      watchNotice: {
        tone: loadWarning === null && saveFailure === null ? 'resumed' : 'problem',
        message: [
          `Resumed watching ${saved.length} folder${saved.length === 1 ? '' : 's'} saved for this mission. New GPX files there will import automatically.`,
          loadWarning,
          saveFailure,
        ].filter((part): part is string => part !== null).join(' '),
      },
      watchResumePending: true,
    }
    publishRuntime()
  }

  /**
   * Saves the mission's watch list as it stands when the save runs: after the
   * saved watches were restored, so an edit made while they loaded keeps them,
   * and after any earlier save. A failure is shown until a later save
   * succeeds [DON-337].
   */
  function saveWatches(missionId: string, missionToken: number, change: 'added' | 'removed'): Promise<void> {
    const store = dependencies.watchedFolderStore
    if (store === undefined) return Promise.resolve()
    const restoration = watchRestoration
    const isCurrent = () => missionToken === missionGeneration && state.activeMissionId === missionId
    const save = watchSaves.then(async () => {
      await restoration
      // The mission's own latest list is saved whichever mission is open now.
      const paths = watchListByMission.get(missionId) ?? []
      try {
        const { backupWarning } = await store.saveWatchedFolders(missionId, paths)
        watchSaveFailures.delete(missionId)
        // Kept for the mission before the guard, so it is shown when that
        // mission opens again, until a save also updates the backup.
        const backupNotice = backupWarning === null ? null : describeBackupWarning(backupWarning)
        if (backupNotice === null) watchBackupWarnings.delete(missionId)
        else watchBackupWarnings.set(missionId, backupNotice)
        if (!isCurrent()) return
        if (backupNotice !== null) {
          // The list is safe; only its backup copy is behind. Say so plainly.
          state = { ...state, watchNotice: { tone: 'problem', message: backupNotice } }
          publishRuntime()
        } else if (state.watchNotice?.tone === 'problem') {
          state = { ...state, watchNotice: null }
          publishRuntime()
        }
      } catch (error) {
        const consequence = change === 'added'
          ? 'The folder is watched now but will be forgotten after a restart; choose it again with Watch Folder to retry saving.'
          : 'The folder may be watched again after a restart; remove it again then.'
        const message = `The watched folder list could not be saved: ${describeWatchError(error)}. ${consequence}`
        // Kept for the mission, so it is shown when that mission opens again.
        watchSaveFailures.set(missionId, message)
        if (!isCurrent()) return
        state = { ...state, watchNotice: { tone: 'problem', message } }
        publishRuntime()
      }
    })
    watchSaves = save
    latestSaveByMission.set(missionId, save)
    return save
  }

  async function importFilesIntoRuntime(
    files: readonly GpxImportFileInput[],
    expectedMissionId: string | null = state.activeMissionId,
    expectedMissionToken: number = missionGeneration,
    source: PathImportSource = DELIBERATE_IMPORT,
  ): Promise<GpxImportOperationResult> {
    if (
      expectedMissionId === null
      || expectedMissionToken !== missionGeneration
      || state.activeMissionId !== expectedMissionId
      || files.length === 0
    ) {
      return operationResult(
        expectedMissionId === null || expectedMissionToken !== missionGeneration || state.activeMissionId !== expectedMissionId
          ? 'stale'
          : 'empty',
      )
    }

    if (!admitImport()) return operationResult('refused')

    state = {
      ...state,
      importing: true,
      error: null,
    }
    publishRuntime()

    const missionId = expectedMissionId
    const missionToken = expectedMissionToken

    try {
      if (missionId === null) {
        state = {
          ...state,
          importing: false,
        }
        publishRuntime()
        return operationResult('stale')
      }
      const { importRendererFiles } = await import('./import-renderer-files')
      const isCurrent = () => missionToken === missionGeneration && state.activeMissionId === missionId
      if (!isCurrent()) return operationResult('stale')
      const { imported, failures, receipts, unchangedCount } = await importRendererFiles(
        dependencies.gpxStore, missionId, state.imports, files, source.skipRetiredSources, isCurrent,
      )
      if (!isCurrent()) return operationResult('stale', imported, failures)

      const mergedImports = mergeGpxImportsByIdentity(state.imports, imported)
      const projectionPage = mergedImports.length <= GPX_RENDERER_PAGE_LIMIT
        ? { entries: mergedImports, nextCursor: nextImportCursor }
        : await readGpxImportProjectionPage(
            missionId,
            undefined,
            () => missionToken === missionGeneration && state.activeMissionId === missionId,
          )
      if (missionToken !== missionGeneration || state.activeMissionId !== missionId) {
        return operationResult('stale', imported, failures)
      }
      const projectionChanged = imported.length > 0
      if (projectionChanged) {
        importPublication += 1
        nextImportCursor = projectionPage.nextCursor
      }
      importErrorRevision += 1
      state = {
        ...state,
        importing: false,
        imports: projectionChanged ? projectionPage.entries : state.imports,
        ...(projectionChanged ? { mapCountScope: 'pending' as const } : {}),
        loadingMoreImports: false,
        importPageNumber: projectionChanged ? 1 : state.importPageNumber,
        hasMoreImports: projectionChanged ? projectionPage.nextCursor !== null : state.hasMoreImports,
        error: describeRendererImportFailures(failures),
      }
      publishRuntime()
      if (projectionChanged) {
        await refreshMap(missionId, () => missionToken === missionGeneration && state.activeMissionId === missionId)
      }
      return operationResult(
        receipts.length > 0 ? 'imported' : failures.length > 0 ? 'failed' : 'empty',
        receipts,
        failures,
        unchangedCount,
      )
    } catch (error) {
      if (state.activeMissionId !== missionId || missionToken !== missionGeneration) return operationResult('stale')
      state = {
        ...state,
        importing: false,
        error: toErrorMessage(error),
        loadingMoreImports: false,
      }
      importErrorRevision += 1
      publishRuntime()
      throw error
    }
  }

  /** Replaces revised projections and appends only genuinely new GPX identities. */
  function mergeGpxImportsByIdentity(
    existing: readonly GpxTrackImport[],
    imported: readonly GpxTrackImport[],
  ): readonly GpxTrackImport[] {
    const byId = new Map(existing.map((entry) => [entry.id, entry]))
    for (const entry of imported) byId.set(entry.id, entry)
    return [...byId.values()].sort((left, right) =>
      left.display_name.localeCompare(right.display_name))
  }

  async function importPathsIntoRuntime(
    paths: readonly string[],
    expectedMissionId: string | null = state.activeMissionId,
    expectedMissionToken: number = missionGeneration,
    source: PathImportSource = DELIBERATE_IMPORT,
  ): Promise<GpxImportOperationResult> {
    const missionId = expectedMissionId
    const missionToken = expectedMissionToken
    if (missionId === null || missionToken !== missionGeneration || state.activeMissionId !== missionId) {
      return operationResult(
        'stale',
      )
    }
    if (paths.length === 0) return operationResult('empty')
    const importNativePaths = dependencies.gpxStore.importGpxEvidencePaths
    if (importNativePaths === undefined) {
      return operationResult('failed', [], [{
        fileName: 'GPX path import',
        reason: 'Native GPX path import is unavailable in this runtime.',
      }])
    }
    if (!admitImport()) return operationResult('refused')
    state = { ...state, importing: true, error: null }
    publishRuntime()
    const isCurrent = () => missionToken === missionGeneration && state.activeMissionId === missionId
    const imports: Awaited<ReturnType<typeof importNativePaths>>['imports'][number][] = []
    const nativeFailures: { readonly sourcePath: string; readonly reason: string }[] = []
    let finishedPaths = 0
    // The worker may have committed evidence. Re-read it using the
    // stopped-import path without dispatching another chunk.
    function checkScope() {
      if (source.areaToken !== undefined && source.areaToken !== areaGeneration) {
        throw new Error('Area scan stopped. Saved tracks retained.')
      }
    }
    let unchangedCount = 0
    let retiredCount = 0
    let retiredIssueCount = 0
    try {
      // One admitted import, sent in store-sized chunks, so a large watched folder is not refused [M-40].
      // A chunk that throws stops the rest: a stalled or crashed worker is likely to fail again, and
      // the error then says exactly which files finished and which were never tried.
      for (let start = 0; start < paths.length; start += NATIVE_IMPORT_CHUNK) {
        checkScope()
        const chunk = paths.slice(start, start + NATIVE_IMPORT_CHUNK)
        let result
        try {
          result = await importNativePaths({
            missionId,
            paths: chunk,
            ...(source.skipRetiredSources ? { skipRetiredSources: true } : {}),
            ...(source.areaToken !== undefined ? { areaScan: true } : {}),
          })
        } catch (error) {
          throw describeStoppedChunk(error, {
            total: paths.length,
            finished: finishedPaths,
            imported: imports.length,
            failed: nativeFailures.length,
            stopped: chunk.length,
          })
        }
        if (!isCurrent()) return operationResult('stale')
        checkScope()
        finishedPaths += chunk.length
        unchangedCount += result.unchanged?.length ?? 0
        retiredCount += result.retiredCount ?? 0
        retiredIssueCount += result.retiredIssueCount ?? 0
        imports.push(...result.imports)
        if ('failures' in result && Array.isArray(result.failures)) nativeFailures.push(...result.failures)
      }
      // Only a new identity, a new revision or a file leaving a shared track changes what is shown; an unchanged rescan keeps the page [M-37].
      const projectionChanged = changesProjection(imports)
      const [importPage, issuePage] = await Promise.all([
        projectionChanged
          ? readGpxImportProjectionPage(missionId, undefined, isCurrent)
          : Promise.resolve(null),
        dependencies.gpxStore.listGpxImportIssues?.({ missionId, limit: 100 })
          ?? Promise.resolve({ entries: [], nextCursor: null }),
      ])
      if (!isCurrent()) return operationResult('stale')
      checkScope()
      if (importPage !== null) {
        importPublication += 1
        nextImportCursor = importPage.nextCursor
      }
      importErrorRevision += 1
      state = {
        ...state,
        importing: false,
        imports: importPage !== null ? importPage.entries : state.imports,
        ...(projectionChanged ? { mapCountScope: 'pending' as const } : {}),
        importPageNumber: importPage !== null ? 1 : state.importPageNumber,
        hasMoreImports: importPage !== null ? importPage.nextCursor !== null : state.hasMoreImports,
        loadingMoreImports: false,
        importIssues: issuePage.entries,
        hasMoreImportIssues: issuePage.nextCursor !== null,
        error: describeImportIssues(issuePage.entries.length, issuePage.nextCursor)
          ?? (nativeFailures.length === 0
            ? null
            : `${nativeFailures.length} GPX file${nativeFailures.length === 1 ? '' : 's'} could not be imported. Exact failure provenance was retained.`),
      }
      publishRuntime()
      if (projectionChanged) await refreshMap(missionId, isCurrent)
      if (!source.skipRetiredSources && isCurrent()) await refreshSources()
      return operationResult(
        imports.length > 0 ? 'imported' : nativeFailures.length > 0 ? 'failed' : 'empty',
        imports,
        nativeFailures.map((failure) => ({
          fileName: fileNameFromPath(failure.sourcePath),
          reason: failure.reason,
        })),
        unchangedCount,
        retiredCount,
        retiredIssueCount,
      )
    } catch (error) {
      if (!isCurrent()) return operationResult('stale')
      // A stopped import may have committed some files and listed the rest as issues: re-read
      // what the store now holds before reporting, so nothing imported is hidden [DON-350] [M-36].
      await rereadAfterFailedImport(missionId, isCurrent)
      if (!isCurrent()) return operationResult('stale')
      state = { ...state, importing: false, loadingMoreImports: false, error: toErrorMessage(error) }
      importErrorRevision += 1
      publishRuntime()
      throw error
    }
  }

  /** True when a returned import is new to the map, carries a different revision, or left a shared track. */
  function changesProjection(
    imports: readonly {
      readonly id: string
      readonly revision_sequence?: number
      readonly separated_from_import_id?: string
    }[],
  ): boolean {
    const known = new Map(state.mapImports.map((entry) => [entry.id, entry.revision_sequence]))
    return imports.some((entry) => {
      if (!known.has(entry.id) || entry.separated_from_import_id !== undefined) return true
      const revision = known.get(entry.id)
      return revision === undefined || entry.revision_sequence === undefined || revision !== entry.revision_sequence
    })
  }

  /** Best-effort re-read of list, issues and map after a failed native import; its own failure stays visible. */
  async function rereadAfterFailedImport(
    missionId: string,
    isCurrent: () => boolean,
    cause = 'the import stopped',
  ): Promise<void> {
    try {
      const [importPage, issuePage] = await Promise.all([
        readGpxImportProjectionPage(missionId, undefined, isCurrent),
        dependencies.gpxStore.listGpxImportIssues?.({ missionId, limit: 100 })
          ?? Promise.resolve({ entries: [], nextCursor: null }),
      ])
      if (!isCurrent()) return
      importPublication += 1
      nextImportCursor = importPage.nextCursor
      state = {
        ...state,
        imports: importPage.entries,
        importPageNumber: 1,
        hasMoreImports: importPage.nextCursor !== null,
        importIssues: issuePage.entries,
        hasMoreImportIssues: issuePage.nextCursor !== null,
      }
    } catch (error) {
      if (!isCurrent()) return
      state = {
        ...state,
        error: appendErrorMessage(state.error, `The GPX list could not be re-read after ${cause}: ${toErrorMessage(error)}`),
      }
    }
    await refreshMap(missionId, isCurrent)
  }

  /**
   * Runs one operator change to a listed track. A refusal means the row may be out of date, for example
   * because a running scan gave its file another track, so the list and map are read again before the
   * reason is passed on for the operator to see [audit B5].
   */
  async function changeListedTrack<T>(missionId: string, missionToken: number, change: () => Promise<T>): Promise<T> {
    try {
      return await change()
    } catch (error) {
      const isCurrent = () => missionToken === missionGeneration && state.activeMissionId === missionId
      if (isCurrent()) {
        await rereadAfterFailedImport(missionId, isCurrent, 'the change was refused')
        if (isCurrent()) {
          state = { ...state, loadingMoreImports: false }
          publishRuntime()
        }
      }
      throw new Error(withoutIpcWrapper(toErrorMessage(error)), { cause: error })
    }
  }

  /** Remembers a saved colour or outing until a map read that started after it has finished. */
  function recordSavedPresentation(
    missionId: string,
    missionToken: number,
    selected: GpxTrackImport,
    updated: GpxTrackImport,
  ): void {
    if (missionToken !== missionGeneration || state.activeMissionId !== missionId) return
    const earlier = savedPresentations.get(selected.id)
    // An outing assignment advances the revision without changing the route.
    // Chain only consecutive operator saves, never a scan's intervening revision.
    const first = earlier?.path === selected.source_path && earlier.patch.revision_sequence === selected.revision_sequence
      ? earlier.first : selected.revision_sequence
    savedPresentations.set(selected.id, {
      sequence: ++presentationSequence, path: selected.source_path, first, patch: presentationOf(updated),
    })
  }

  /** Applies saves newer than a read's start to its entries, and forgets saves the read already holds. */
  function mergeSavedPresentations(entries: readonly GpxTrackImport[], readFrom: number): readonly GpxTrackImport[] {
    for (const [importId, saved] of savedPresentations) {
      if (saved.sequence <= readFrom) savedPresentations.delete(importId)
    }
    if (savedPresentations.size === 0) return entries
    return entries.map((entry) => {
      const saved = savedPresentations.get(entry.id)
      if (saved === undefined || saved.path !== entry.source_path || entry.revision_sequence === undefined
        || saved.first === undefined || entry.revision_sequence < saved.first
        || saved.patch.revision_sequence === undefined || entry.revision_sequence > saved.patch.revision_sequence) return entry
      return { ...entry, ...saved.patch }
    })
  }

  /**
   * Re-reads the whole map projection. On failure the last map stays drawn and the operator is told,
   * so a track never disappears without words [DON-350] [M-87].
   */
  async function refreshMap(missionId: string, isCurrent: () => boolean, filtering = false): Promise<void> {
    const listMapPage = dependencies.gpxStore.listGpxMapProjectionPage
    if (listMapPage === undefined) return
    const token = ++mapRefreshToken
    const readFrom = presentationSequence
    const stillCurrent = () => token === mapRefreshToken && isCurrent()
    try {
      // Remember day changes made before the first source snapshot, even if no files are missing.
      awaitingSources = !!dependencies.watchedFolderStore?.readGpxSources && !sourceVersion && !sourceError
      if (awaitingSources) return
      if (!sourceVersion && sourceError) throw new Error(sourceError)
      const projection = await readGpxMapProjection({ listGpxMapProjectionPage: listMapPage }, missionId, stillCurrent, selection)
      if (projection === null || !stillCurrent()) return
      state = {
        ...state,
        // The last good map stays drawn until this read finishes; it then carries the latest saves.
        mapImports: mergeSavedPresentations(projection.entries, readFrom),
        mapImportTotal: projection.totalActive,
        mapFiltered: projection.filtered ?? 0,
        mapCountScope: 'mission',
        mapCoverageNotice: describeGpxMapCoverage(projection),
      }
    } catch (error) {
      if (!stillCurrent()) return
      const reason = toErrorMessage(error)
      state = { ...state, mapCountScope: 'stale', mapCoverageNotice: filtering
        ? 'GPX map not refreshed. Selection unconfirmed. Tracks may be missing. Retry the selection. ' + reason
        : describeGpxMapRefreshFailure(state.mapImports.length, reason) }
    }
    publishRuntime()
  }

  function canListWatchedPaths(): boolean {
    return dependencies.gpxStore.importGpxEvidencePaths !== undefined
      && (dependencies.watchSource?.listWatchedDirectoryPaths !== undefined
        || dependencies.watchSource?.listDirectoryPaths !== undefined)
  }

  /** Prefers the watched-folder listing, which is not capped at Import Folder's 100 files [M-40]. */
  async function listWatchedPaths(directoryPath: string): Promise<WatchedGpxDirectoryListing> {
    const source = dependencies.watchSource
    if (source?.listWatchedDirectoryPaths !== undefined) return await source.listWatchedDirectoryPaths(directoryPath)
    if (source?.listDirectoryPaths !== undefined) {
      return { paths: await source.listDirectoryPaths(directoryPath), omittedCount: 0 }
    }
    throw new Error('Watched GPX folder listing is unavailable in this runtime.')
  }

  /** Adds a scan's warnings to the operator error line once every folder has been imported. */
  function publishScanNotices(notices: readonly (string | null)[], missionId: string, missionToken: number): void {
    const present = notices.filter((notice): notice is string => notice !== null)
    if (present.length === 0 || missionToken !== missionGeneration || state.activeMissionId !== missionId) return
    let error = state.error
    for (const notice of present) error = appendErrorMessage(error, notice)
    state = { ...state, error }
    publishRuntime()
  }

  /** Keeps a rejected selection visible while the admitted operation is active. */
  function admitImport(): boolean {
    if (!state.importing) {
      state = { ...state, error: null }
      return true
    }
    const notice = 'Another GPX import is in progress. This request was not imported. Retry after it finishes.'
    if (state.error !== notice) {
      state = { ...state, error: notice }
      publishRuntime()
    }
    return false
  }

  /** Publishes the current runtime state without retaining a stale admission notice. */
  function publishRuntime(): void {
    if (dependencies.gpxStore.listGpxMapProjectionPage === undefined
      && (state.mapImports !== state.imports || state.mapCountScope !== 'page')) {
      // Without a map projection the map can draw only the visible page, and says so [DON-350].
      state = {
        ...state,
        mapImports: selection ? state.imports.filter(row => !state.omittedTracks?.includes(row.id)
          && !state.missingGpxIds?.includes(row.id) && !(row.outing_id && state.omittedDays?.includes(row.outing_id))) : state.imports,
        mapImportTotal: state.imports.length,
        mapCountScope: 'page',
        mapCoverageNotice: describeGpxGaps(state.imports, describeListPageMapCoverage(
          state.imports.length,
          state.hasMoreImports || state.importPageNumber > 1,
        )),
      }
    }
    dependencies.applyRuntime(state)
  }

  /** Replaces the current renderer window instead of accumulating GPX geometry. */
  async function loadImportPage(cursor: string | undefined, pageNumber: number): Promise<void> {
    const missionId = state.activeMissionId
    const token = refreshToken
    const publication = importPublication
    if (missionId === null) return
    state = { ...state, loadingMoreImports: true, error: null }
    publishRuntime()
    try {
      const page = await readGpxImportProjectionPage(
        missionId,
        cursor,
        () => token === refreshToken && publication === importPublication && state.activeMissionId === missionId,
      )
      if (token !== refreshToken || publication !== importPublication || state.activeMissionId !== missionId) return
      nextImportCursor = page.nextCursor
      state = {
        ...state,
        imports: page.entries,
        importPageNumber: pageNumber,
        hasMoreImports: page.nextCursor !== null,
        loadingMoreImports: false,
      }
      publishRuntime()
    } catch (error) {
      if (token !== refreshToken || publication !== importPublication || state.activeMissionId !== missionId) return
      state = { ...state, loadingMoreImports: false, error: appendErrorMessage(state.error, toErrorMessage(error)) }
      publishRuntime()
    }
  }

  /** Describes one bounded issue page without implying it is the whole retained set. */
  function describeImportIssues(count: number, nextCursor: string | null): string | null {
    if (count === 0) return null
    const prefix = nextCursor === null ? String(count) : `At least ${count}`
    const suffix = nextCursor === null
      ? ''
      : ' Additional retained GPX import issues are available beyond this bounded page.'
    return `${prefix} persisted GPX import issue${count === 1 ? ' requires' : 's require'} operator review. Exact failure provenance was retained.${suffix}`
  }

  /** Reads one renderer projection window with mission-staleness fencing. */
  async function readGpxImportProjectionPage(
    missionId: string,
    cursor: string | undefined,
    isCurrent: () => boolean,
  ) {
    const { readGpxImportProjectionPage: readPage } = await import('./read-gpx-import-pages')
    return await readPage(dependencies.gpxStore, missionId, cursor, isCurrent)
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'GPX import failed.'
}

/** Adds a distinct runtime error once while bounding operator-facing text. */
function appendErrorMessage(existing: string | null, next: string): string {
  if (existing === null || existing === '') return next
  if (existing.includes(next)) return existing
  return `${existing} ${next}`.slice(0, 2_000)
}

/** Creates an explicit renderer import outcome so refusal and staleness cannot look empty. */
function operationResult(
  outcome: GpxImportOperationOutcome,
  imports: readonly GpxImportResult[] = [],
  failures?: readonly GpxImportOperationFailure[],
  unchangedCount = 0,
  retiredCount = 0,
  retiredIssueCount = 0,
): GpxImportOperationResult {
  return {
    outcome, imports,
    ...(failures?.length ? { failures } : {}),
    ...(unchangedCount ? { unchangedCount } : {}),
    ...(retiredCount ? { retiredCount } : {}),
    ...(retiredIssueCount ? { retiredIssueCount } : {}),
  }
}

/** Summarizes renderer-only failures without claiming native durable evidence retention. */
function describeRendererImportFailures(
  failures: readonly GpxImportOperationFailure[],
): string | null {
  if (failures.length === 0) return null
  const names = failures.slice(0, 3).map((failure) => `${failure.fileName}: ${failure.reason}`)
  const suffix = failures.length > names.length
    ? ` ${failures.length - names.length} additional renderer file failure${failures.length - names.length === 1 ? '' : 's'} were not shown.`
    : ''
  return `Could not import ${failures.length} GPX file${failures.length === 1 ? '' : 's'}. Failed-source evidence was not saved by this import path: ${names.join('; ')}.${suffix}`
}

/** Keeps a multi-directory rescan's partial failure visible after later success. */
function describeOperationFailures(failures: readonly GpxImportOperationFailure[]): string {
  const details = failures.slice(0, 3)
    .map((failure) => `${failure.fileName}: ${failure.reason.replace(/\.+$/u, '')}`)
  const suffix = failures.length > details.length
    ? ` ${failures.length - details.length} additional failure${failures.length - details.length === 1 ? '' : 's'} were not shown.`
    : ''
  return `${failures.length} GPX file${failures.length === 1 ? '' : 's'} could not be imported during this rescan: ${details.join('; ')}.${suffix}`
}

/** Compare the displayed file and revision, including when a track changes in place. */
function matchesSelection(entry: GpxTrackImport, selected: GpxTrackImport): boolean {
  return entry.id === selected.id && entry.mission_id === selected.mission_id
    && entry.source_path === selected.source_path && entry.revision_sequence === selected.revision_sequence
}

/** Keep the map's simplified geometry while applying the saved presentation. */
function presentationOf(updated: GpxTrackImport) {
  return {
    metadata_json: updated.metadata_json,
    ...(updated.outing_id === undefined ? {} : { outing_id: updated.outing_id }),
    ...(updated.revision_sequence === undefined ? {} : { revision_sequence: updated.revision_sequence }),
  }
}

type SavedPresentation = {
  readonly sequence: number
  readonly path: string
  readonly first: number | undefined
  readonly patch: ReturnType<typeof presentationOf>
}

type StoppedChunkProgress = {
  readonly total: number
  readonly finished: number
  readonly imported: number
  readonly failed: number
  readonly stopped: number
}

/**
 * Adds the whole-import picture to a chunk's failure: which files finished, which were in the
 * stopped chunk (its own message says how far it got) and which were never tried [DON-350] [M-40].
 */
function describeStoppedChunk(error: unknown, progress: StoppedChunkProgress): unknown {
  // A single-chunk import is fully described by the store's own message.
  if (progress.total <= progress.stopped) return error
  const notTried = progress.total - progress.finished - progress.stopped
  const finished = progress.finished === 0
    ? 'it stopped in the first part'
    : `${progress.finished} finished before the stop (${progress.imported} imported or updated`
      + `${progress.failed > 0 ? `, ${progress.failed} failed` : ''})`
  const cause = toErrorMessage(error).replace(/\.?$/u, '.')
  const described = new Error(
    `${cause} Of ${progress.total} GPX files in this import, ${finished}; `
      + `${notTried} ${notTried === 1 ? 'was' : 'were'} not tried. Import or rescan again to try them.`,
  )
  if (error instanceof Error) described.name = error.name
  return described
}

function describeOmittedWatchedFiles(directoryPath: string, omittedCount: number): string | null {
  if (omittedCount <= 0) return null
  return `Watched folder ${directoryPath} holds more than ${WATCHED_LISTING_LIMIT} GPX files; `
    + `only the ${WATCHED_LISTING_LIMIT} most recently changed are watched and ${omittedCount} are not. `
    + 'Move older files to another folder.'
}

/** Operator wording for a list that saved while its backup copy did not [DON-337]. */
function describeBackupWarning(warning: string): string {
  return `${warning.replace(/\.$/u, '')}. The folder will still be watched after a restart. Check the disk and free space; the backup is retried on the next change.`
}

/** Operator words for a watch-store or folder error, without Electron's IPC wrapper text. */
function describeWatchError(error: unknown): string {
  return withoutIpcWrapper(toErrorMessage(error)).replace(/\.+$/u, '')
}

/** Removes the text Electron puts in front of a store error. */
function withoutIpcWrapper(message: string): string {
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

/** The failures that belong to GPX files, leaving out folders that could not be opened. */
function fileFailuresOf(
  failures: readonly GpxImportOperationFailure[],
  folders: readonly string[],
): readonly GpxImportOperationFailure[] {
  return failures.filter((failure) => !folders.includes(failure.fileName))
}

/** Says a watched folder could not be opened, that its new files are not importing, and what to do. */
function describeUnopenableWatchedFolder(directoryPath: string, error: unknown): string {
  return `Watched folder ${directoryPath} could not be opened: ${describeWatchError(error)}. New GPX files there are not being imported. Reconnect the folder or drive and press Rescan Watches, or remove it from Watched Folders.`
}

/** Names a watched folder that could not be listed, in words a volunteer can act on. */
function describeWatchedFolderFailure(failure: GpxImportOperationFailure): string {
  return `Watched folder ${failure.fileName} could not be read: ${failure.reason.replace(/\.+$/u, '')}. Check the folder is still connected, then select it again.`
}

/** Extracts a display-safe file name from a native source path. */
function fileNameFromPath(sourcePath: string): string {
  return sourcePath.split(/[\\/]/u).at(-1) ?? sourcePath
}
