import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'

import { createDesktopGpxImportSource } from '../infrastructure/gpx-import-source/desktop-gpx-import-source'
import { getGpxImportColor } from '../features/gpx/gpx-style'
import { hasGpxPositionGap } from '../features/gpx/read-gpx-map-projection'
import {
  acknowledgeGpxProblem,
  beginGpxAction,
  clearGpxActionResult,
  clearRefusedGpxChange,
  dismissRefusedGpxChanges,
  recordGpxActionResult,
  recordRefusedGpxChange,
  showGpxActionResult,
  useGpxStore,
  type GpxActionOutcome,
  type GpxActionRequest,
  type GpxActionResult,
} from '../features/gpx/gpx-store'
import type { GpxImportOperationFailure, GpxImportOperationResult } from '../features/gpx/start-gpx-runtime'
import type { GpxTrackImport } from '../infrastructure/mission-store/tauri-mission-store'
import { isTauriRuntimeAvailable } from '../lib/tauri-runtime'
import { isElectronRuntimeAvailable } from '../lib/desktop-runtime'
import { ColorPaletteInput } from './color-palette-input'
import { RetiredGpxTracks } from './retired-gpx-tracks'
import type { groupGpxPage } from '../features/gpx/group-gpx-page'
import { folderName } from '../features/gpx/gpx-area-folders'
import { describeGpxMapVisibility, gpxProjectionWarning, type GpxMapVisibility } from '../features/gpx/gpx-map-visibility'
import { revealGpxImportOnMap, revealNewGpxImportsOnMap } from '../features/gpx/gpx-map-reveal'
import { useLayerCatalogStore } from '../features/layers/layer-catalog-store'
import { useLayerVisibilitySaveStore } from '../features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { useMissionStore } from '../features/mission/mission-store'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT } from '../lib/saved-text-limit'

const gpxImportSource = createDesktopGpxImportSource()

// Keep the main panel synchronous. Only load the optional folder editor on
// deliberate opening, with reserved space so Helicopters stays put (DON-355).
const GpxGroups = lazy(() => import('./gpx-groups').catch(() => ({
  default: () => <p role="alert">Cannot load GPX groups. Restart when safe.</p>,
})))
const GpxAreaFolders = lazy(async () => {
  try {
    return { default: (await import('./gpx-area-folders')).GpxAreaFolders }
  } catch {
    console.error('GPX area folder controls could not be loaded.')
    return { default: () => <p role="alert">Area folders could not open. Use Watch Folder to choose a subfolder directly.</p> }
  }
})

/**
 * Renders GPX import and watched-folder controls for operational track ingest.
 */
export function GpxImportPanel() {
  const controller = useGpxStore((state) => state.controller)
  const activeMissionId = useGpxStore((state) => state.activeMissionId)
  const imports = useGpxStore((state) => state.imports)
  const mapImports = useGpxStore((state) => state.mapImports)
  const mapImportTotal = useGpxStore((state) => state.mapImportTotal)
  const filtered = useGpxStore(state => state.mapFiltered ?? 0)
  const omitted = useGpxStore(state => state.omittedTracks)
  const days = useGpxStore(state => state.omittedDays)
  const missing = useGpxStore(state => state.missingGpxIds)
  const copies = useGpxStore(state => state.savedCopies)
  const mapCountScope = useGpxStore((state) => state.mapCountScope)
  const outings = useGpxStore((state) => state.outings)
  const watchedDirectories = useGpxStore((state) => state.watchedDirectories)
  const activeTree = useGpxStore(state => state.areaRoot)
  const scanWarning = useGpxStore(state => state.areaScanWarning)
  const pendingMove = useGpxStore(state => state.pendingGpxMove)
  const sourceWarning = useGpxStore(state => state.gpxSourceWarning)
  const [foldersOpen, setFoldersOpen] = useState(false)
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [chosenRoot, setChosenRoot] = useState<{ mission: string; path: string; group: typeof groupGpxPage } | null>(null)
  const openMissionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const areaRoot = foldersOpen && chosenRoot?.mission === activeMissionId && openMissionId === activeMissionId
    && watchedDirectories.includes(chosenRoot.path) ? chosenRoot.path : null
  const groupedImports = useMemo(() => areaRoot && chosenRoot ? chosenRoot.group(imports, areaRoot)
    : imports.map(entry => ({ entry, heading: undefined })), [imports, areaRoot, chosenRoot])
  const retryMapOnly = watchedDirectories.length === 0 && mapCountScope === 'stale'
  const watchNotice = useGpxStore((state) => state.watchNotice)
  const gpxGroupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const hiddenGpxImportIds = useLayerVisibilityStore((state) => state.hiddenGpxImportIds)
  const importIssues = useGpxStore((state) => state.importIssues)
  const importPageNumber = useGpxStore((state) => state.importPageNumber)
  const hasMoreImports = useGpxStore((state) => state.hasMoreImports)
  const loadingMoreImports = useGpxStore((state) => state.loadingMoreImports)
  const hasMoreImportIssues = useGpxStore((state) => state.hasMoreImportIssues)
  const loading = useGpxStore((state) => state.loading)
  const importing = useGpxStore((state) => state.importing)
  const error = useGpxStore((state) => state.error)
  const allRefusedChanges = useGpxStore((state) => state.refusedChanges)
  // Another mission's refusal must not look like a failure in this one.
  const refusedChanges = allRefusedChanges.filter((refused) => refused.missionId === activeMissionId)
  const catalogAvailable = useLayerCatalogStore((state) =>
    state.controller !== null && state.missionId === openMissionId && state.root.children.length > 0,
  )
  const visibilitySaving = useLayerVisibilitySaveStore((state) => state.pending > 0)
  const visibilityError = useLayerVisibilitySaveStore((state) => state.error?.missionId === openMissionId ? state.error.message : null)
  // A result is shown in its own mission; an unseen problem is also shown elsewhere, apart and named [DON-473].
  const actionResults = useGpxStore((state) => state.actionResults)
  const status = actionResults.find((entry) => entry.missionId === activeMissionId)
  const lateProblems = actionResults.filter((entry) => entry.unseen && entry.missionId !== activeMissionId)
  const statusRef = useSeenGpxProblem(status)
  const [assignmentActor, setAssignmentActor] = useState('')
  const actorTooLong = describeSavedTextOverLimit('Coordinator name', assignmentActor, SAVED_NAME_LIMIT)

  const mapById = useMemo(() => new Map(mapImports.map(entry => [entry.id, entry])), [mapImports])

  const desktopAvailable = isTauriRuntimeAvailable() || isElectronRuntimeAvailable()
  const canImport = controller !== null && desktopAvailable && !loading && !importing
  const importSummary = useMemo(
    () => {
      // Counts what is drawn, not what is listed: "5 shown" used to appear
      // while every track was hidden in Layers [DON-319].
      // The map holds every drawable import mission-wide, not only this list page [DON-350].
      const onMap = mapImports.filter((entry) =>
        describeGpxMapVisibility(entry.id, gpxGroupVisibility, hiddenGpxImportIds) === 'on_map').length
      const hidden = mapImports.length - onMap
      const notDrawn = Math.max(0, mapImportTotal - mapImports.length - filtered)
      const paged = hasMoreImports || importPageNumber > 1
      const page = `Page ${importPageNumber} · ${imports.length} track${imports.length === 1 ? '' : 's'} on this page`
      const watched = `${watchedDirectories.length} watched`
      if (mapCountScope === 'pending') return `${page} · Checking map counts · ${watched}`
      if (mapCountScope === 'stale') return `${page} · Map counts out of date · ${watched}`
      const total = mapCountScope === 'mission' && (paged || mapImportTotal !== imports.length)
        ? `${mapImportTotal} active track${mapImportTotal === 1 ? '' : 's'}`
        : paged ? 'This page' : `${imports.length} listed`
      return `${total} · ${onMap} on map${hidden > 0 ? `, ${hidden} hidden in Layers` : ''}${filtered ? `, ${filtered} filtered or missing` : ''}${notDrawn > 0 ? `, ${notDrawn} not drawn` : ''}${paged ? ` · ${page}` : ''} · ${watched}`
    },
    [filtered, gpxGroupVisibility, hasMoreImports, hiddenGpxImportIds, importPageNumber, imports.length, mapCountScope, mapImportTotal, mapImports, watchedDirectories.length],
  )

  return (
    <section
      className="rounded-2xl border border-stone-800/60 bg-stone-950/30 p-4 text-sm"
      data-testid="gpx-import-panel"
    >
      <div>
        <h3 className="text-[13px] font-semibold uppercase tracking-wider text-stone-300">
          GPX Tracks
        </h3>
        <p className="mt-1 text-xs text-stone-300">
          Import files, ingest folders, and watch operational refresh paths.
        </p>
        {/* A plain line: as a pill it wrapped onto three lines at 1440 px [DON-319]. */}
        <p className="mt-2 text-[11px] font-semibold text-stone-200" data-testid="gpx-import-summary">
          {importSummary}
        </p>
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        <ActionButton
          disabled={!canImport}
          label={importing ? 'Importing…' : 'Import Files'}
          onClick={() => void handleImportFiles()}
          testId="gpx-import-files"
        />
        <ActionButton
          disabled={!canImport}
          label="Import Folder"
          onClick={() => void handleImportFolder()}
          testId="gpx-import-folder"
        />
        <ActionButton
          disabled={!canImport}
          label="Watch Folder"
          onClick={() => void handleWatchFolder()}
          testId="gpx-watch-folder"
        />
        <ActionButton
          disabled={controller === null || importing || (!retryMapOnly && watchedDirectories.length === 0)}
          label={retryMapOnly ? 'Retry GPX map' : 'Rescan Watches'}
          onClick={() => void handleRescan()}
          testId="gpx-rescan-watches"
        />
      </div>

      {!desktopAvailable ? (
        <p className="sar-helper-text mt-3" data-testid="gpx-import-desktop-note">
          GPX import controls are available in the desktop app.
        </p>
      ) : null}
      {/* Above the open mission's retained issues, so another mission's problem is not read with them [DON-528]. */}
      {lateProblems.map((late) => (
        <div className="mt-3 text-sm font-semibold text-rose-300" data-testid="gpx-late-problem" key={late.missionId ?? ''} role="alert">
          <p>{late.missionName === null ? 'For another mission' : `For mission “${late.missionName}”`}: {late.message}</p>
          <button
            className="mt-2 rounded-lg border border-stone-500 bg-stone-800 px-2 py-1 text-[11px] font-semibold text-stone-100"
            data-testid="gpx-late-problem-dismiss"
            onClick={() => acknowledgeGpxProblem(late.missionId)}
            type="button"
          >
            Dismiss
          </button>
        </div>
      ))}
      {status !== undefined ? (
        <p
          className={`mt-3 text-sm ${status.tone === 'problem' ? 'font-semibold text-rose-300' : 'text-emerald-300'}`}
          data-testid="gpx-import-status"
          ref={statusRef}
          role={status.tone === 'problem' ? 'alert' : 'status'}
        >
          {status.message}
        </p>
      ) : null}
      {scanWarning && <p className="mt-3 text-sm font-semibold text-rose-300" role="alert" data-testid="gpx-area-warning">{scanWarning}</p>}
      {sourceWarning && <p className="mt-3 text-sm font-semibold text-rose-300 break-words" role="alert" data-testid="gpx-source-warning">{sourceWarning}</p>}
      {watchNotice !== null ? (
        <p
          className={`mt-3 text-sm ${watchNotice.tone === 'problem' ? 'font-semibold text-rose-300' : 'text-emerald-300'}`}
          data-testid="gpx-watch-notice"
          data-tone={watchNotice.tone}
          role={watchNotice.tone === 'problem' ? 'alert' : 'status'}
        >
          {watchNotice.message}
        </p>
      ) : null}
      {error !== null ? (
        <p className="mt-3 text-sm text-rose-300" data-testid="gpx-import-error">
          {error}
        </p>
      ) : null}
      {visibilityError === null ? null : (
        <div className="sticky top-0 z-10 mt-3 bg-[var(--sar-panel-sunken)]">
          <p className="sar-inline-alert p-2 text-[13px] text-amber-100" data-testid="gpx-visibility-error" role="alert">
            {visibilityError}
          </p>
        </div>
      )}
      {importIssues.length > 0 ? (
        <section
          aria-label="Retained GPX import issues"
          className="mt-3 rounded-xl border border-rose-500/40 bg-rose-950/20 p-3"
          data-testid="gpx-import-issues"
        >
          <h4 className="text-xs font-semibold uppercase tracking-wider text-rose-200">
            Retained import issues
          </h4>
          <ul className="mt-2 space-y-2">
            {importIssues.map((issue) => (
              <li className="text-xs text-rose-100" key={`${issue.batch_id}:${issue.file_name}:${issue.recorded_at}`}>
                <strong>{issue.file_name}</strong>: {issue.reason}
                {(issue.rejection_count ?? 0) > 0 ? (
                  <span className="mt-1 block font-semibold">
                    {issue.rejection_count} rejected point/segment record{issue.rejection_count === 1 ? '' : 's'} retained with the exact source.
                  </span>
                ) : null}
                {issue.projection_warnings !== undefined && issue.projection_warnings.length > 0 ? (
                  <span className="mt-1 block font-semibold">
                    Some retained issue fields were shortened for safe display. The persisted record remains authoritative.
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {hasMoreImportIssues ? (
            <p className="mt-2 text-xs font-semibold text-rose-100" data-testid="gpx-import-issues-more">
              Additional retained issues exist beyond this bounded page. Review the persisted mission evidence record before closeout.
            </p>
          ) : null}
        </section>
      ) : null}
      {refusedChanges.length > 0 ? (
        <div className="mt-3 text-sm font-semibold text-rose-300" data-testid="gpx-refused-changes" role="alert">
          {refusedChanges.map((refused) => (
            <p data-testid="gpx-refused-change" key={refused.key}>{refused.message}</p>
          ))}
          <button
            className="mt-2 rounded-lg border border-stone-500 bg-stone-800 px-2 py-1 text-[11px] font-semibold text-stone-100"
            data-testid="gpx-refused-changes-dismiss"
            onClick={dismissRefusedGpxChanges}
            type="button"
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {controller?.retiredTracks && openMissionId !== null && activeMissionId === openMissionId && (
        <RetiredGpxTracks key={openMissionId} missionId={openMissionId} tracks={controller.retiredTracks}
          beginRestore={() => {
            const request = beginRequest(openMissionId)
            clearGpxActionResult(openMissionId)
            return (name) => recordGpxActionResult(request, done(`Restored GPX track ${name}.`))
          }} />
      )}
      <input
        className="mt-3 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100"
        data-testid="gpx-outing-assigned-by"
        maxLength={SAVED_NAME_LIMIT}
        onChange={(event) => setAssignmentActor(event.target.value)}
        placeholder="Coordinator name for outing assignments"
        value={assignmentActor}
      />
      {actorTooLong !== null ? <p className="mt-1 text-xs text-rose-300" role="alert">{actorTooLong}</p> : null}

      <div className="mt-4 space-y-3">
        <PanelList
          emptyMessage="No watched folders. Use Watch Folder above to auto-import new tracks."
          wrapPaths
          items={watchedDirectories.map((directoryPath) => ({
            id: directoryPath,
            primary: folderName(directoryPath) + (activeTree === directoryPath ? ' · Includes subfolders' : ''),
            secondary: directoryPath,
            actionLabel: 'Remove',
            onAction: () => {
              controller?.removeWatchedDirectory(directoryPath)
              // Not a new request: an import still reading its folder must be able to report a failure after this.
              showGpxActionResult({ missionId: activeMissionId, missionName: null }, done(`Stopped watching ${directoryPath}`))
            },
          }))}
          testId="gpx-watch-list"
          title="Watched Folders"
        />

        {(watchedDirectories.length > 0 || pendingMove) && activeMissionId !== null && activeMissionId === openMissionId && gpxImportSource.areaFolders && (
          <div className="space-y-2 text-xs">
            <button type="button" className="rounded-lg border border-stone-500 bg-stone-800 px-3 py-2 font-semibold"
              data-testid="gpx-area-open" aria-expanded={foldersOpen} onClick={() => { setChosenRoot(null); setFoldersOpen(!foldersOpen) }}>
              {foldersOpen ? 'Close area folders' : 'Manage area folders'}
            </button>
            {foldersOpen && <div className="h-80 overflow-y-auto">
              <Suspense fallback={<p role="status">Opening area folders…</p>}>
                <GpxAreaFolders key={JSON.stringify([activeMissionId, areaRoot])}
                  root={areaRoot ?? ''} roots={watchedDirectories} missionId={activeMissionId}
                  source={gpxImportSource.areaFolders} disabled={!canImport}
                  chooseRoot={setChosenRoot} watch={watchPath} />
              </Suspense>
            </div>}
          </div>
        )}
        {controller?.areaLinks && activeMissionId && activeMissionId === openMissionId && <div>
          <button type="button" className="rounded border border-stone-500 px-2 py-1 text-xs font-semibold" aria-expanded={groupsOpen}
            onClick={() => setGroupsOpen(!groupsOpen)}>GPX groups and days</button>
          {groupsOpen && <div className="h-80 overflow-y-auto">
            <Suspense fallback={<p role="status">Opening GPX groups…</p>}>
              <GpxGroups key={activeMissionId} missionId={activeMissionId} />
            </Suspense>
          </div>}
        </div>}
        <PanelList
          emptyMessage="No GPX tracks imported. Use the buttons above to import files or folders."
          items={groupedImports.map(({ entry, heading }) => ({
            heading,
            id: entry.id,
            primary: entry.display_name,
            secondary: entry.source_path,
            revision: entry.revision_sequence,
            color: getGpxImportColor(entry.metadata_json),
            onColorChange: (color) => void handleColorChange(entry, color),
            outingId: entry.outing_id ?? '',
            outings,
            outingAssignmentDisabled: assignmentActor.trim() === '' || actorTooLong !== null,
            onOutingChange: (outingId: string) => void handleAssignOuting(entry, outingId),
            actionLabel: 'Retire',
            onAction: () => void handleDeleteImport(entry),
            mapVisibility: describeGpxMapVisibility(entry.id, gpxGroupVisibility, hiddenGpxImportIds),
            mapWarning: missing?.includes(entry.id) ? copies?.includes(entry.id)
              ? 'Saved copy enabled. Original files missing. Check GPX groups.' : 'Files missing. Hidden until verified or a saved copy is selected.'
              : entry.outing_id && days?.includes(entry.outing_id) ? 'Day hidden in Layers.'
                : omitted?.includes(entry.id) ? 'Filtered in GPX groups.'
                  : gpxProjectionWarning(entry, mapById.get(entry.id), mapCountScope),
            positionGap: hasGpxPositionGap(entry) || hasGpxPositionGap(mapById.get(entry.id) ?? {}),
            unverified: mapById.get(entry.id)?.positionUnverified === true,
            onShowOnMap: () => revealGpxImportOnMap(entry.id, entry.mission_id),
            showOnMapDisabled: visibilitySaving || !catalogAvailable || entry.mission_id !== openMissionId,
          }))}
          testId="gpx-import-list"
          title="Imported Tracks"
        />
        {hasMoreImports || importPageNumber > 1 ? (
          <div
            className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3"
            data-testid="gpx-import-pagination"
          >
            <p className="text-xs font-semibold text-amber-100">
              Page {importPageNumber} · {imports.length} track{imports.length === 1 ? '' : 's'} on this page.
              {hasMoreImports ? ' More imported evidence is available.' : ' This is the final page.'}
            </p>
            <div className="mt-2 flex gap-2">
              {importPageNumber > 1 ? (
                <ActionButton
                  disabled={controller === null || loadingMoreImports}
                  label="Return to First Page"
                  onClick={() => void controller?.returnToFirstImports()}
                  testId="gpx-import-first-page"
                />
              ) : null}
              {hasMoreImports ? (
                <ActionButton
                  disabled={controller === null || loadingMoreImports}
                  label={loadingMoreImports ? 'Loading…' : 'Show Next Page'}
                  onClick={() => void controller?.loadNextImports()}
                  testId="gpx-import-next-page"
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )

  /** When an import operation starts; the store stamps new tracks after this. */
  function operationStart(): string {
    return new Date().toISOString()
  }

  async function handleImportFiles(): Promise<void> {
    if (controller === null) {
      return
    }

    const missionAtRequest = useGpxStore.getState().activeMissionId
    const request = beginRequest(missionAtRequest)
    try {
      const paths = await gpxImportSource.chooseFilePaths()
      if (paths.length === 0) return
      if (hasMissionChanged(missionAtRequest)) {
        recordGpxActionResult(request, describeImportResult({ outcome: 'stale', imports: [] }, 'GPX import'))
        return
      }
      const startedAt = operationStart()
      const result = isElectronRuntimeAvailable()
        ? await controller.importPaths(paths)
        : await importFilesForMission(paths, missionAtRequest)
      revealNewGpxImportsOnMap(result, startedAt, missionAtRequest)
      recordGpxActionResult(request, describeImportResult(result, 'GPX import'))
    } catch (error) {
      recordGpxActionResult(request, problem(`GPX import failed: ${toErrorMessage(error)}`))
    }
  }

  async function handleImportFolder(): Promise<void> {
    if (controller === null) {
      return
    }

    const missionAtRequest = useGpxStore.getState().activeMissionId
    const request = beginRequest(missionAtRequest)
    try {
      const directoryPath = await gpxImportSource.chooseDirectoryPath()
      if (directoryPath === null) return
      if (hasMissionChanged(missionAtRequest)) {
        recordGpxActionResult(request, describeImportResult({ outcome: 'stale', imports: [] }, `GPX folder ${directoryPath}`))
        return
      }
      let result: GpxImportOperationResult
      const startedAt = operationStart()
      if (isElectronRuntimeAvailable() && gpxImportSource.listDirectoryPaths !== undefined) {
        result = await importPathsForMission(await gpxImportSource.listDirectoryPaths(directoryPath), missionAtRequest)
      } else {
        const files = await gpxImportSource.listDirectoryFiles(directoryPath)
        result = hasMissionChanged(missionAtRequest)
          ? { outcome: 'stale', imports: [] }
          : await controller.importFiles(files)
      }
      revealNewGpxImportsOnMap(result, startedAt, missionAtRequest)
      recordGpxActionResult(request, describeImportResult(result, `GPX folder ${directoryPath}`))
    } catch (error) {
      recordGpxActionResult(request, problem(`GPX folder import failed: ${toErrorMessage(error)}`))
    }
  }

  async function watchPath(path: string, request: GpxActionRequest) {
    if (!controller || useGpxStore.getState().controller !== controller) throw new Error('GPX is not ready. Retry when the mission opens.')
    const startedAt = operationStart()
    const result = await controller.addWatchedDirectory(path)
    revealNewGpxImportsOnMap(result, startedAt, request.missionId)
    recordGpxActionResult(request, describeImportResult(result, 'Watching ' + path))
  }

  async function handleWatchFolder(): Promise<void> {
    if (controller === null) {
      return
    }

    const missionAtRequest = useGpxStore.getState().activeMissionId
    const request = beginRequest(missionAtRequest)
    try {
      const directoryPath = await gpxImportSource.chooseDirectoryPath()
      if (directoryPath === null) return
      if (hasMissionChanged(missionAtRequest)) {
        recordGpxActionResult(request, describeImportResult({ outcome: 'stale', imports: [] }, `Watching ${directoryPath}`))
        return
      }
      await watchPath(directoryPath, request)
    } catch (error) {
      recordGpxActionResult(request, problem(`Watch folder failed: ${toErrorMessage(error)}`))
    }
  }

  async function handleRescan(): Promise<void> {
    if (controller === null) {
      return
    }

    const missionAtRequest = useGpxStore.getState().activeMissionId
    const request = beginRequest(missionAtRequest)
    try {
      const startedAt = operationStart()
      const offered = new Set<string>()
      // Register finished folders before a slow later folder returns. The
      // final result may include tracks already offered by the folder callback.
      const reveal = (result: GpxImportOperationResult) => {
        const imports = result.imports.filter((entry) => !offered.has(entry.id))
        const registered = revealNewGpxImportsOnMap({ ...result, imports }, startedAt, missionAtRequest)
        for (const id of registered) offered.add(id)
      }
      const result = await controller.rescanWatchedDirectories(reveal, 'manual')
      reveal(result)
      const receipt = describeImportResult(result, 'Rescan')
      const prefix = retryMapOnly && result.outcome === 'empty' ? '' : receipt.message + ' '
      recordGpxActionResult(request, result.mapRetry === 'failed'
        ? problem(prefix + 'Map not refreshed. Check the map warning and retry.')
        : result.mapRetry === 'pending' ? problem(prefix + 'Map refresh still pending.')
        : retryMapOnly && result.mapRetry === 'refreshed' ? done('GPX map refreshed.') : receipt)
    } catch (error) {
      recordGpxActionResult(request, problem(`Rescan failed: ${toErrorMessage(error)}`))
    }
  }

  async function handleDeleteImport(selected: GpxTrackImport): Promise<void> {
    const { id: importId, mission_id: missionId, display_name: displayName } = selected
    if (controller === null) {
      return
    }

    const request = beginRequest(missionId)
    try {
      const didDelete = await controller.deleteImport(selected)
      clearRefusedGpxChange(`retire:${importId}`)
      recordGpxActionResult(request,
        done(didDelete
          ? `Retired GPX import ${displayName}. Its evidence remains in mission history.`
          : `GPX import ${displayName} was already retired.`),
      )
    } catch (error) {
      recordRefusedGpxChange({ key: `retire:${importId}`, missionId, message: `GPX import ${displayName} was not retired. ${toErrorMessage(error)}` })
    }
  }

  async function handleColorChange(selected: GpxTrackImport, color: string): Promise<void> {
    const { id: importId, mission_id: missionId, display_name: displayName } = selected
    if (controller === null) return
    try {
      const updated = await controller.updateImportColor(selected, color)
      if (updated !== null) clearRefusedGpxChange(`colour:${importId}`)
    } catch (error) {
      recordRefusedGpxChange({ key: `colour:${importId}`, missionId, message: `The colour of ${displayName} was not changed. ${toErrorMessage(error)}` })
    }
  }

  async function handleAssignOuting(selected: GpxTrackImport, outingId: string): Promise<void> {
    const { id: importId, mission_id: missionId, display_name: displayName } = selected
    if (controller === null || outingId === '' || assignmentActor.trim() === '') return
    const request = beginRequest(missionId)
    try {
      const updated = await controller.assignImportToOuting(selected, outingId, assignmentActor)
      if (updated !== null) clearRefusedGpxChange(`outing:${importId}`)
      recordGpxActionResult(request, updated === null
        ? problem('GPX outing assignment was unavailable.')
        : done(`Assigned ${updated.display_name} to the selected outing as a new evidence revision.`))
    } catch (error) {
      recordRefusedGpxChange({ key: `outing:${importId}`, missionId, message: `${displayName} was not assigned to the outing. ${toErrorMessage(error)}` })
    }
  }

  /** Starts an action for a mission, keeping the name of the open one for a late problem. */
  function beginRequest(missionId: string | null): GpxActionRequest {
    const open = useMissionStore.getState().currentMission
    return beginGpxAction(missionId, open !== null && open.id === missionId ? open.name : null)
  }

  /** Checks that an awaited picker or file read still belongs to the active mission. */
  function hasMissionChanged(missionAtRequest: string | null): boolean {
    return useGpxStore.getState().activeMissionId !== missionAtRequest
  }

  /** Reads browser-selected files only while the mission selected at click time remains active. */
  async function importFilesForMission(
    paths: readonly string[],
    missionAtRequest: string | null,
  ): Promise<GpxImportOperationResult> {
    if (hasMissionChanged(missionAtRequest)) return { outcome: 'stale', imports: [] }
    const files = await gpxImportSource.readFiles(paths)
    if (hasMissionChanged(missionAtRequest)) return { outcome: 'stale', imports: [] }
    return await controller!.importFiles(files)
  }

  /** Dispatches native paths only while the mission selected at click time remains active. */
  async function importPathsForMission(
    paths: readonly string[],
    missionAtRequest: string | null,
  ): Promise<GpxImportOperationResult> {
    if (hasMissionChanged(missionAtRequest)) return { outcome: 'stale', imports: [] }
    return await controller!.importPaths(paths)
  }
}

/** How often an unseen problem is checked for being on screen. */
const SEEN_CHECK_MS = 500

/**
 * Marks a problem as seen once the middle of its message is what the screen
 * shows there, in its own mission. Asked of the screen, not worked out from
 * positions, so a message scrolled away or covered by Settings or a dialog
 * does not count, and one taller than the panel does once scrolled through.
 * Nothing announces a cover closing, so it is checked while unseen [DON-528].
 */
function useSeenGpxProblem(status: GpxActionResult | undefined): React.RefObject<HTMLParagraphElement | null> {
  const lineRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (status === undefined || !status.unseen) return undefined
    const check = () => {
      const line = lineRef.current
      if (line === null || document.hidden) return
      const box = line.getBoundingClientRect()
      const shown = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      if (shown !== null && line.contains(shown)) acknowledgeGpxProblem(status.missionId)
    }
    check()
    const timer = window.setInterval(check, SEEN_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [status])
  return lineRef
}

function done(message: string): GpxActionOutcome {
  return { tone: 'done', message }
}

function problem(message: string): GpxActionOutcome {
  return { tone: 'problem', message }
}

/** Gives an import result its words and tone; anything left out or not run is a problem, never a success. */
function describeImportResult(result: GpxImportOperationResult, context: string): GpxActionOutcome {
  const skipped = [
    result.unchangedCount && `${result.unchangedCount} unchanged`,
    result.retiredCount && `${result.retiredCount} retired`,
  ].filter(Boolean)
  const detail = result.areaIncomplete && !result.imports.length && !result.failures?.length
    ? '' : describeImportOutcome(result, context)
  const message = (result.areaIncomplete ? 'Area scan incomplete. ' : '') + detail + (skipped.length ? ` Skipped ${skipped.join(', ')}.` : '')
    + (result.retiredIssueCount
      ? ` ${result.retiredIssueCount} retired file${result.retiredIssueCount === 1 ? ' is' : 's are'} still changed or unreadable. Check retained import issues.`
      : '')
  if (result.outcome === 'imported' && result.imports.some(hasGpxPositionGap)) {
    return problem(`${message} GPX gaps. Points with no fix or invalid coordinates were excluded. Check the original tracks.`)
  }
  const succeeded = !result.areaIncomplete && !result.retiredIssueCount && (result.outcome === 'empty'
    || (result.outcome === 'imported' && (result.failures?.length ?? 0) === 0))
  return (succeeded ? done : problem)(message)
}

/** Produces an operator-facing sentence for each explicit import outcome. */
function describeImportOutcome(result: GpxImportOperationResult, context: string): string {
  switch (result.outcome) {
    case 'imported': {
      const tracks = new Set(result.imports.map(entry => entry.id)).size
      const duplicates = result.imports.filter(entry => entry.duplicate).length
      const restored = result.imports.filter(entry => entry.restored).length
      const details = [
        (result.imports.length > 1 || duplicates) && `${tracks} distinct track${tracks === 1 ? '' : 's'}`,
        duplicates && `${duplicates} duplicate${duplicates === 1 ? '' : 's'}`,
        restored && `${restored} restored from retired tracks`,
      ].filter(Boolean)
      const imported = `${result.imports.length} GPX file${result.imports.length === 1 ? '' : 's'}`
        + (details.length ? ` (${details.join(', ')})` : '')
      const failureSuffix = result.failures === undefined || result.failures.length === 0
        ? ''
        : ` ${result.failures.length} file${result.failures.length === 1 ? '' : 's'} failed: ${nameFailures(result.failures)}`
      if (context === 'GPX import') return `Imported ${imported}.${failureSuffix}`
      if (context === 'Rescan') return `Rescan imported ${imported}.${failureSuffix}`
      if (context.startsWith('Watching ')) return `${context}. Imported ${imported}.${failureSuffix}`
      return `${context} imported ${imported}.${failureSuffix}`
    }
    case 'empty':
      return `${context} found no new GPX files.`
    case 'refused':
      return `${context} was deferred because another GPX import is in progress. Retry after it finishes.`
    case 'stale':
      return `${context} was not applied because the active mission changed. Select the files or folder again.`
    case 'failed': {
      const failures = result.failures ?? []
      return failures.length === 0
        ? `${context} could not import the selected GPX files.`
        : `${context} could not import ${failures.length} GPX file${failures.length === 1 ? '' : 's'}: ${nameFailures(failures)}`
    }
  }
}

/** Names the first failed files and why, so the message is complete in whichever mission it is read [DON-528]. */
function nameFailures(failures: readonly GpxImportOperationFailure[]): string {
  const named = failures.slice(0, 3).map((failure) => `${failure.fileName}: ${failure.reason.replace(/\.+$/u, '')}`)
  const more = failures.length - named.length
  return `${[...named, ...(more > 0 ? [`and ${more} more`] : [])].join('; ')}.`
}

/** Converts an import failure into safe text for the status line. */
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The operation failed.'
}

function ActionButton(props: {
  readonly disabled: boolean
  readonly label: string
  readonly onClick: () => void
  readonly testId: string
}) {
  return (
    <button
      className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:cursor-not-allowed disabled:opacity-40"
      data-testid={props.testId}
      disabled={props.disabled}
      onClick={props.onClick}
      type="button"
    >
      {props.label}
    </button>
  )
}

function PanelList(props: {
  readonly wrapPaths?: boolean
  readonly title: string
  readonly testId: string
  readonly emptyMessage: string
  readonly items: readonly {
    readonly heading?: string | undefined
    readonly id: string
    readonly primary: string
    readonly secondary: string
    readonly revision?: number | undefined
    readonly color?: string
    readonly onColorChange?: (color: string) => void
    readonly outingId?: string
    readonly outings?: readonly { readonly id: string; readonly label: string }[]
    readonly outingAssignmentDisabled?: boolean
    readonly onOutingChange?: (outingId: string) => void
    readonly actionLabel: string
    readonly onAction: () => void
    readonly mapVisibility?: GpxMapVisibility
    readonly mapWarning?: string | null
    readonly positionGap?: boolean
    readonly unverified?: boolean
    readonly onShowOnMap?: () => void
    readonly showOnMapDisabled?: boolean
  }[]
}) {
  return (
    <div className="rounded-xl border border-stone-700 bg-stone-900/30 p-3">
      <p className="text-[13px] font-semibold uppercase tracking-wider text-stone-200">
        {props.title}
      </p>
      <div className="mt-3 space-y-2" data-testid={props.testId}>
        {props.items.length === 0 ? (
          <p className="text-xs font-medium italic text-stone-300">{props.emptyMessage}</p>
        ) : (
          props.items.map((item) => (
            <div
              className="flex flex-col gap-3 rounded-lg border border-stone-700 bg-stone-950/40 px-3 py-2"
              // Close open controls when a scan changes the file or its contents.
              key={`${item.id}\n${item.secondary}\n${item.revision ?? ''}`}
            >
              {item.heading && <h4 className="break-all text-xs font-bold text-stone-200">{item.heading}</h4>}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className={(props.wrapPaths ? 'break-all' : 'truncate') + ' text-sm font-medium text-stone-100'}>{item.primary}</p>
                  <p className={(props.wrapPaths ? 'break-all' : 'truncate') + ' text-[11px] text-stone-300'}>{item.secondary}</p>
                  {item.positionGap && <p className="text-xs font-bold text-amber-200">GPX gaps. No fix or invalid coordinates. Check the original track.</p>}
                  {item.unverified && <p className="text-xs font-bold text-amber-200">Unverified GPX track. The line may cross gaps. Check the original file.</p>}
                </div>
                <button
                  className="rounded-lg border border-stone-500 bg-stone-800 px-2 py-1 text-[11px] font-semibold text-stone-100 hover:border-amber-300"
                  data-testid={`${props.testId}-${item.id.replace(/[^a-zA-Z0-9]+/g, '-')}`}
                  onClick={item.onAction}
                  type="button"
                >
                  {item.actionLabel}
                </button>
              </div>
              {item.mapVisibility !== undefined ? (
                <div className="flex items-center justify-between gap-3 text-[11px]" data-testid={`gpx-map-visibility-${item.id}`}>
                  {item.mapWarning ? (
                    <span className="font-semibold text-amber-200">{item.mapWarning}</span>
                  ) : item.mapVisibility === 'on_map' ? (
                    <span className="text-stone-300">On map</span>
                  ) : (
                    <>
                      <span className="font-semibold text-amber-200">
                        Hidden on map ({item.mapVisibility === 'group_hidden' ? 'GPX Tracks is off in Layers' : 'this track is off in Layers'})
                      </span>
                      <button
                        className="rounded-lg border border-amber-300/60 bg-stone-800 px-2 py-1 font-semibold text-amber-100 disabled:opacity-50"
                        data-testid={`gpx-show-on-map-${item.id}`}
                        disabled={item.showOnMapDisabled}
                        onClick={item.onShowOnMap}
                        type="button"
                      >
                        Show on map
                      </button>
                    </>
                  )}
                </div>
              ) : null}
              {item.color !== undefined && item.onColorChange !== undefined ? (
                <ColorPaletteInput
                  label="Track colour"
                  onChange={item.onColorChange}
                  testId={`gpx-import-color-${item.id}`}
                  value={item.color}
                />
              ) : null}
              {item.outings !== undefined && item.onOutingChange !== undefined ? (
                <label className="text-[11px] text-stone-300">Static evidence outing
                  <select
                    className="mt-1 w-full rounded border border-stone-700 bg-stone-950 p-2"
                    data-testid={`gpx-import-outing-${item.id}`}
                    disabled={item.outingAssignmentDisabled}
                    onChange={(event) => item.onOutingChange?.(event.target.value)}
                    value={item.outingId ?? ''}
                  >
                    <option value="">Unassigned — static evidence remains explicit</option>
                    {item.outings.map((outing) => <option key={outing.id} value={outing.id}>{outing.label}</option>)}
                  </select>
                </label>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
