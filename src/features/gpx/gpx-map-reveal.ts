import { getGpxImportFeatureNodeId, getGpxImportLayerNodeId } from '../layers/layer-catalog-ids'
import { useLayerCatalogStore } from '../layers/layer-catalog-store'
import { findCatalogNode } from '../layers/layer-catalog-tree'
import type { LayerCatalogRootNode } from '../layers/layer-catalog-types'
import { queueLayerSubtreeVisibility } from '../layers/layer-subtree-visibility'
import { useMissionStore } from '../mission/mission-store'
import { useGpxStore } from './gpx-store'
import type { GpxImportOperationResult } from './start-gpx-runtime'

type PendingGpxImports = {
  readonly missionId: string
  readonly ids: Set<string>
  readonly check: () => void
}

let pendingImports: PendingGpxImports | null = null

/** Reveals the chosen track and takes account of fresh imports already waiting to be shown. */
export function revealGpxImportOnMap(importId: string, missionId: string): void {
  const { missionId: catalogMissionId, root } = useLayerCatalogStore.getState()
  if (catalogMissionId !== missionId || root.children.length === 0) return
  void queueGpxReveal(missionId, (currentRoot) => {
    const featureId = getGpxImportFeatureNodeId(importId)
    if (findCatalogNode(currentRoot, featureId) === null) throw new Error('the track is not ready in Layers')
    return [
      featureId,
      ...readReadyImports(currentRoot, pendingImports?.missionId === missionId ? pendingImports.ids : [])
        .flatMap((track) => track.visible ? [track.featureId] : []),
    ]
  })
}

/**
 * Collects fresh drawable tracks across imports. They wait for Layers rows
 * even if the GPX panel closes. Reveals resolve the shared set just before
 * planning so a waiting track is never treated as an unrelated sibling.
 * Returns the track IDs registered for reveal.
 */
export function revealNewGpxImportsOnMap(
  result: GpxImportOperationResult,
  startedAt: string,
  missionId: string | null,
): readonly string[] {
  if (missionId === null || readOpenMissionId() !== missionId || result.outcome === 'stale') return []
  const newIds = new Set(result.imports.flatMap((entry) =>
    !entry.duplicate && entry.imported_at !== undefined && entry.imported_at >= startedAt
      ? [entry.id]
      : [],
  ))
  const drawableIds = useGpxStore.getState().mapImports
    .filter((entry) => entry.mission_id === missionId && newIds.has(entry.id))
    .map((entry) => entry.id)
  if (drawableIds.length === 0) return []
  const pending = pendingImports?.missionId === missionId ? pendingImports : watchForImportedTracks(missionId)
  for (const id of drawableIds) pending.ids.add(id)
  pending.check()
  return drawableIds
}

/** Schedules a single visibility job for the fresh tracks currently ready in Layers. */
function watchForImportedTracks(missionId: string): PendingGpxImports {
  const ids = new Set<string>()
  let queued = false

  const stop = () => {
    if (pendingImports === pending) pendingImports = null
    stopCatalog()
    stopMission()
  }
  const stopMission = useMissionStore.subscribe((state) => {
    if (state.currentMission?.id !== missionId) stop()
  })
  const check = () => {
    const catalog = useLayerCatalogStore.getState()
    if (pendingImports !== pending || queued || catalog.missionId !== missionId || catalog.controller === null || catalog.loading) return
    const projectedIds = new Set(useGpxStore.getState().mapImports.map((entry) => entry.id))
    for (const id of ids) {
      if (!projectedIds.has(id)) ids.delete(id)
    }
    if (ids.size === 0) {
      stop()
      return
    }
    // Let the queue check any read error against the controller. A missing
    // row stays pending whether that read was refused or has recovered.
    if (catalog.error === null && readReadyImports(catalog.root, ids).length === 0) return

    queued = true
    let consumedTargets = false
    void queueGpxReveal(missionId, (root) => {
      const tracks = readReadyImports(root, ids)
      for (const track of tracks) ids.delete(track.importId)
      consumedTargets = tracks.length > 0
      return tracks.flatMap((track) => track.visible ? [track.featureId] : [])
    }).finally(() => {
      queued = false
      // Wait for a new publication after an attempt that did not find any
      // rows. The controller may already have published while we were queued.
      if (consumedTargets || useLayerCatalogStore.getState() !== catalog) check()
    })
  }
  const pending = { missionId, ids, check }
  const stopCatalog = useLayerCatalogStore.subscribe(check)
  pendingImports = pending
  return pending
}

/** Reads fresh targets in the current catalog and honours any earlier explicit hide. */
function readReadyImports(root: LayerCatalogRootNode, importIds: Iterable<string>) {
  return [...importIds].flatMap((importId) => {
    const layer = findCatalogNode(root, getGpxImportLayerNodeId(importId))
    const feature = findCatalogNode(root, getGpxImportFeatureNodeId(importId))
    if (layer === null || feature === null) return []
    return [{ importId, featureId: feature.id, visible: layer.isVisible && feature.isVisible }]
  })
}

/** Resolves the track rows at the front of the visibility queue and reports through the shared save state. */
async function queueGpxReveal(
  missionId: string,
  readNodeIds: (root: LayerCatalogRootNode) => readonly string[],
): Promise<void> {
  const { controller } = useLayerCatalogStore.getState()
  if (controller === null || readOpenMissionId() !== missionId) return
  let closed = false
  const stop = useMissionStore.subscribe((state) => {
    if (state.currentMission?.id !== missionId) closed = true
  })
  await queueLayerSubtreeVisibility({
    readMissionId: () => closed ? null : readOpenMissionId(),
    readRoot: () => {
      const catalog = useLayerCatalogStore.getState()
      if (catalog.missionId !== missionId) throw new Error('Layers is still loading for this mission')
      return catalog.root
    },
    controller,
    nodeId: readNodeIds,
    visible: true,
    revealAncestors: true,
  }).catch(() => undefined).finally(stop)
}

/** Reads the authoritative mission, which changes before GPX and Layers finish refreshing. */
function readOpenMissionId(): string | null {
  return useMissionStore.getState().currentMission?.id ?? null
}
