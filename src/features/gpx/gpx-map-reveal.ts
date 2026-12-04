import { getGpxImportFeatureNodeId, getGpxImportLayerNodeId } from '../layers/layer-catalog-ids'
import { useLayerCatalogStore } from '../layers/layer-catalog-store'
import { findCatalogNode } from '../layers/layer-catalog-tree'
import { queueLayerSubtreeVisibility } from '../layers/layer-subtree-visibility'
import { useMissionStore } from '../mission/mission-store'
import { useGpxStore } from './gpx-store'
import type { GpxImportOperationResult } from './start-gpx-runtime'

/** Reveals exactly the chosen track through the same save as Layers [DON-411]. */
export function revealGpxImportOnMap(importId: string, missionId: string): void {
  queueGpxReveal(missionId, [importId], false)
}

/**
 * Shows the drawable tracks created by one import together. The import
 * publishes the map projection before the catalog bridge can list its rows.
 * Wait for those rows even if the GPX panel closes in the meantime.
 */
export function revealNewGpxImportsOnMap(
  result: GpxImportOperationResult,
  startedAt: string,
  missionId: string | null,
): void {
  if (missionId === null || readOpenMissionId() !== missionId || result.outcome === 'stale') return
  const newIds = new Set(result.imports.flatMap((entry) =>
    entry.imported_at !== undefined && entry.imported_at >= startedAt
      ? [entry.id]
      : [],
  ))
  const drawableIds = (ids: ReadonlySet<string>) => useGpxStore.getState().mapImports
    .filter((entry) => entry.mission_id === missionId && ids.has(entry.id))
    .map((entry) => entry.id)
  const waiting = new Set(drawableIds(newIds))
  if (waiting.size === 0) return

  const stop = () => {
    stopCatalog()
    stopMission()
  }
  const stopMission = useMissionStore.subscribe((state) => {
    if (state.currentMission?.id !== missionId) stop()
  })
  const tryReveal = () => {
    const catalog = useLayerCatalogStore.getState()
    if (catalog.missionId !== missionId || catalog.controller === null || catalog.loading) return
    const ids = drawableIds(waiting)
    if (catalog.error === null && ids.some((id) => !findCatalogNode(catalog.root, getGpxImportFeatureNodeId(id)))) return
    stop()
    if (ids.length > 0) queueGpxReveal(missionId, ids, true)
  }
  const stopCatalog = useLayerCatalogStore.subscribe(tryReveal)
  tryReveal()
}

/** Resolves the track rows at the front of the visibility queue and reports through the shared save state. */
function queueGpxReveal(missionId: string, importIds: readonly string[], fromImport: boolean): void {
  const { controller } = useLayerCatalogStore.getState()
  if (controller === null || readOpenMissionId() !== missionId) return
  let closed = false
  const stop = useMissionStore.subscribe((state) => {
    if (state.currentMission?.id !== missionId) closed = true
  })
  void queueLayerSubtreeVisibility({
    readMissionId: () => closed ? null : readOpenMissionId(),
    readRoot: () => {
      const catalog = useLayerCatalogStore.getState()
      if (catalog.missionId !== missionId) throw new Error('Layers is still loading for this mission')
      return catalog.root
    },
    controller,
    nodeId: (root) => importIds.flatMap((id) => {
      const layer = findCatalogNode(root, getGpxImportLayerNodeId(id))
      const feature = findCatalogNode(root, getGpxImportFeatureNodeId(id))
      if (layer === null || feature === null) {
        if (fromImport) return [] // A new track may have been retired while waiting.
        throw new Error('the track is not ready in Layers')
      }
      // Respect any explicit hide that was saved before this reveal reached the queue.
      if (fromImport && (!layer.isVisible || !feature.isVisible)) return []
      return [feature.id]
    }),
    visible: true,
    revealAncestors: true,
  }).catch(() => undefined).finally(stop)
}

/** Reads the authoritative mission, which changes before GPX and Layers finish refreshing. */
function readOpenMissionId(): string | null {
  return useMissionStore.getState().currentMission?.id ?? null
}
