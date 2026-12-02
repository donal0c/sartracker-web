import type {
  Drawing,
  GpxTrackImport,
  Helicopter,
  Marker,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { Measurement } from '../measurements/measurement-types'
import { formatNumberedMeasurementLabel } from '../measurements/start-measurement-runtime'
import type { NormalizedTrackingDevice } from '../tracking/tracking-types'
import { buildLayerCatalogTree } from './layer-catalog-builder'
import type { LayerCatalogNode } from './layer-catalog-tree'
import { createEmptyLayerCatalogTree } from './layer-catalog-types'
import type {
  LayerCatalogMetadataEntry,
  LayerCatalogNodeKind,
  LayerCatalogMetadataPatch,
  LayerCatalogRootNode,
  PatchLayerCatalogMetadataInput,
} from './layer-catalog-types'

type LayerCatalogStoreBoundary = {
  readonly listMetadata: (missionId: string) => Promise<readonly LayerCatalogMetadataEntry[]>
  /** One all-or-nothing change; resolves with the rows as committed [DON-406]. */
  readonly patchMetadata: (
    input: PatchLayerCatalogMetadataInput,
  ) => Promise<readonly LayerCatalogMetadataEntry[]>
}

/** One node's wanted visibility within a single saved change. */
export type LayerVisibilityChange = { readonly nodeId: string; readonly visible: boolean }

export type LayerCatalogRuntimeState = {
  readonly missionId: string | null
  readonly root: LayerCatalogRootNode
  readonly metadataEntries: readonly LayerCatalogMetadataEntry[]
  readonly loading: boolean
  readonly error: string | null
  readonly selectedNodeId: string | null
}

type StartLayerCatalogRuntimeDependencies = {
  readonly layerCatalogStore: LayerCatalogStoreBoundary
  readonly applyRuntime: (runtime: LayerCatalogRuntimeState) => void
}

type RefreshCatalogInput = {
  readonly missionId: string | null
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly markers: readonly Marker[]
  readonly drawings: readonly Drawing[]
  readonly helicopters: readonly Helicopter[]
  readonly gpxImports: readonly GpxTrackImport[]
  readonly measurements: readonly Measurement[]
  readonly coverage?: NonNullable<Parameters<typeof buildLayerCatalogTree>[0]['coverage']>
}

export type LayerCatalogController = {
  readonly refreshCatalog: (input: RefreshCatalogInput) => Promise<void>
  readonly forceRefresh: () => Promise<void>
  /**
   * Resolves once no catalog refresh is running: null when the catalog holds
   * the saved rows as last read, otherwise why it does not (the read failed,
   * or it is still loading). A reveal is planned only after null, so it never
   * works from a tree that misses something already saved [DON-406].
   */
  readonly whenRead: () => Promise<string | null>
  /**
   * Takes layer rows another store transaction committed for this mission
   * (saving a new drawing shows its layer), so the catalog and map follow at
   * once. Rows for a mission that is no longer open are ignored [DON-406].
   */
  readonly applyCommittedEntries: (missionId: string, entries: readonly LayerCatalogMetadataEntry[]) => void
  readonly selectNode: (nodeId: string | null) => void
  readonly renameNode: (nodeId: string, alias: string | null) => Promise<void>
  readonly setNodeVisibility: (nodeId: string, visible: boolean) => Promise<void>
  readonly setNodeVisibilities: (nodeIds: readonly string[], visible: boolean) => Promise<void>
  /**
   * Saves every change as one all-or-nothing write. The catalog (and so the
   * map) changes only after it is committed, and only to what was committed.
   */
  readonly setVisibilities: (changes: readonly LayerVisibilityChange[]) => Promise<void>
  readonly reorderNode: (
    parentNodeId: string,
    orderedNodeIds: readonly string[],
  ) => Promise<void>
}

export async function startLayerCatalogRuntime(
  dependencies: StartLayerCatalogRuntimeDependencies,
): Promise<LayerCatalogController> {
  let missionId: string | null = null
  let root = createEmptyLayerCatalogTree().root
  let metadataEntries: readonly LayerCatalogMetadataEntry[] = []
  let loading = false
  let error: string | null = null
  let selectedNodeId: string | null = null
  let lastDevices: readonly NormalizedTrackingDevice[] = []
  let lastMarkers: readonly Marker[] = []
  let lastDrawings: readonly Drawing[] = []
  let lastHelicopters: readonly Helicopter[] = []
  let lastGpxImports: readonly GpxTrackImport[] = []
  let lastMeasurements: readonly Measurement[] = []
  let lastCoverage: RefreshCatalogInput['coverage']
  let nodeIndex = buildNodeIndex(root)
  let latestRefreshRequestId = 0
  let refreshInvalidationVersion = 0
  let lastPublishedInputSignature: string | null = null
  // Bumped whenever the catalog moves to another mission; writes started before
  // a bump must not merge into or rebuild the new mission's catalog [DON-341].
  let missionGeneration = 0
  const refreshesInFlight = new Set<Promise<void>>()
  /** Remembers a refresh while it runs, so a show or hide can wait for the latest catalog. */
  const track = (refresh: Promise<void>): Promise<void> => {
    refreshesInFlight.add(refresh)
    void refresh.then(() => refreshesInFlight.delete(refresh), () => refreshesInFlight.delete(refresh))
    return refresh
  }

  publishRuntime()

  return {
    refreshCatalog: (input) => track((async () => {
      if (missionId !== input.missionId) {
        missionGeneration += 1
        latestRefreshRequestId += 1
        metadataEntries = []
        root = createEmptyLayerCatalogTree().root
        nodeIndex = buildNodeIndex(root)
        selectedNodeId = null
        error = null
        lastPublishedInputSignature = null
      }
      missionId = input.missionId
      lastDevices = input.devices
      lastMarkers = input.markers
      lastDrawings = input.drawings
      lastHelicopters = input.helicopters
      lastGpxImports = input.gpxImports
      lastMeasurements = input.measurements
      lastCoverage = input.coverage

      if (missionId === null) {
        metadataEntries = []
        root = createEmptyLayerCatalogTree().root
        nodeIndex = buildNodeIndex(root)
        selectedNodeId = null
        loading = false
        error = null
        lastPublishedInputSignature = null
        publishRuntime()
        return
      }

      const inputSignature = buildRefreshInputSignature(input)
      if (inputSignature === lastPublishedInputSignature) {
        return
      }

      await readSavedRows(missionId, () => inputSignature)
    })()),
    forceRefresh: () => track((async () => {
      if (missionId === null) {
        return
      }
      await readSavedRows(missionId, () => buildRefreshInputSignature({
        missionId,
        devices: lastDevices,
        markers: lastMarkers,
        drawings: lastDrawings,
        helicopters: lastHelicopters,
        gpxImports: lastGpxImports,
        measurements: lastMeasurements,
        ...(lastCoverage === undefined ? {} : { coverage: lastCoverage }),
      })).catch(() => undefined)
    })()),
    whenRead: async () => {
      // A refresh can start another; after a few rounds say so rather than wait forever.
      for (let round = 0; round < 5 && refreshesInFlight.size > 0; round += 1) {
        await Promise.allSettled([...refreshesInFlight])
      }
      if (refreshesInFlight.size > 0) return 'the layer list is still loading'
      return error === null ? null : `the layer list could not be read: ${error}`
    },
    applyCommittedEntries: (committedMissionId, entries) => {
      if (committedMissionId !== missionId || entries.length === 0) return
      mergeCommitted(entries)
    },
    selectNode: (nodeId) => {
      selectedNodeId = nodeId
      publishRuntime()
    },
    renameNode: async (nodeId, alias) => {
      // Only the alias changes; the stored visibility is kept, whatever this catalog shows [DON-406].
      await persistPatches([{ nodeId, change: { alias } }])
    },
    setNodeVisibility: async (nodeId, visible) => {
      await persistPatches([{ nodeId, change: { isVisible: visible } }])
    },
    setNodeVisibilities: async (nodeIds, visible) => {
      await persistPatches(nodeIds.map((nodeId) => ({ nodeId, change: { isVisible: visible } })))
    },
    setVisibilities: async (changes) => {
      await persistPatches(changes.map(({ nodeId, visible }) => ({ nodeId, change: { isVisible: visible } })))
    },
    reorderNode: async (parentNodeId, orderedNodeIds) => {
      const parent = requireNode(parentNodeId)
      const nextOrder = mergeChildOrder(getChildNodeIds(parent), orderedNodeIds)
      await persistPatches(nextOrder.map((nodeId, index) => ({ nodeId, change: { displayOrder: index } })))
    },
  }

  /**
   * Saves the changes as one all-or-nothing store write, then rebuilds the
   * catalog from the rows the store committed. Nothing is published before the
   * write commits, so a failed write leaves the catalog and map as saved, and
   * a write that ends after the mission changed never touches the new one.
   */
  async function persistPatches(
    changes: readonly {
      readonly nodeId: string
      readonly change: Pick<LayerCatalogMetadataPatch, 'isVisible' | 'alias' | 'displayOrder'>
    }[],
  ): Promise<void> {
    if (changes.length === 0) return
    refreshInvalidationVersion += 1
    const missionId = assertMissionId()
    const generationAtStart = missionGeneration
    const patches = changes.map(({ nodeId, change }): LayerCatalogMetadataPatch => {
      const node = requireNode(nodeId)
      return {
        nodeId,
        parentNodeId: node.parentId,
        nodeKind: assertMutableNodeKind(node.kind),
        defaults: { isVisible: node.isVisible, alias: node.alias ?? null, displayOrder: node.displayOrder },
        ...change,
      }
    })
    const committed = await dependencies.layerCatalogStore.patchMetadata({ missionId, patches })
    if (generationAtStart !== missionGeneration) throw new LayerCatalogMissionChangedError()
    mergeCommitted(committed)
  }

  /**
   * Reads the saved rows and rebuilds the catalog from them. A read that a
   * save overtook (the save was sent after the read) may miss that save, so
   * its answer, good or bad, is not used and is not counted as a read: the
   * rows are read once more. If that read is overtaken too it stops and
   * reports that Layers could not be refreshed, which the operator can
   * retry; it never keeps reading unseen. Only a newer read, or a change of
   * mission, replaces this one. Resolves once the rows are applied; a failed
   * read is reported in the catalog and rejects [DON-406].
   */
  async function readSavedRows(readMissionId: string, signature: () => string): Promise<void> {
    const requestId = ++latestRefreshRequestId
    loading = true
    publishRuntime()
    for (let attempt = 1; ; attempt += 1) {
      const invalidationVersionAtStart = refreshInvalidationVersion
      let nextMetadataEntries: readonly LayerCatalogMetadataEntry[] = []
      let failure: { readonly error: unknown } | null = null
      try {
        nextMetadataEntries = await dependencies.layerCatalogStore.listMetadata(readMissionId)
      } catch (runtimeError) {
        failure = { error: runtimeError }
      }
      if (requestId !== latestRefreshRequestId) return
      if (invalidationVersionAtStart !== refreshInvalidationVersion) {
        if (attempt === 1) continue
        failure = { error: new Error(LAYERS_NOT_REFRESHED) }
      }
      if (failure !== null) {
        loading = false
        error = toErrorMessage(failure.error)
        publishRuntime()
        throw failure.error
      }
      metadataEntries = nextMetadataEntries
      lastPublishedInputSignature = signature()
      error = null
      rebuild()
      return
    }
  }

  /**
   * Puts committed rows into the catalog and republishes. The store handles
   * calls in the order they were sent and answers in that order, so rows that
   * arrive here are never older than the ones already held.
   */
  function mergeCommitted(committed: readonly LayerCatalogMetadataEntry[]): void {
    metadataEntries = committed.reduce(
      (currentEntries, nextEntry) => upsertMetadataEntry(currentEntries, nextEntry),
      metadataEntries,
    )
    rebuild()
  }

  function buildRoot(): LayerCatalogRootNode {
    return buildLayerCatalogTree({
      missionId,
      devices: lastDevices,
      markers: lastMarkers,
      drawings: lastDrawings,
      helicopters: lastHelicopters,
      gpxImports: lastGpxImports,
      measurements: lastMeasurements,
      metadataEntries,
      ...(lastCoverage === undefined ? {} : { coverage: lastCoverage }),
    })
  }

  /** Rebuilds the tree from what is held. A failed read stays reported until a read succeeds. */
  function rebuild(): void {
    root = buildRoot()
    nodeIndex = buildNodeIndex(root)
    loading = false
    if (selectedNodeId !== null && !nodeIndex.has(selectedNodeId)) {
      selectedNodeId = null
    }
    publishRuntime()
  }

  function publishRuntime(): void {
    dependencies.applyRuntime({
      missionId,
      root,
      metadataEntries,
      loading,
      error,
      selectedNodeId,
    })
  }

  function assertMissionId(): string {
    if (missionId === null) {
      throw new Error('Layer catalog is not attached to an active mission.')
    }

    return missionId
  }

  function requireNode(nodeId: string): LayerCatalogNode {
    const node = nodeIndex.get(nodeId)
    if (node === undefined) {
      throw new Error(`Layer catalog node was not found: ${nodeId}`)
    }

    return node
  }
}

/** Shown when two reads in a row were each overtaken by a save. What was saved is shown; only the re-read is missing. */
const LAYERS_NOT_REFRESHED = 'Layers could not be refreshed because changes were being saved at the same time. Your changes were saved. Press Retry.'

function buildRefreshInputSignature(input: RefreshCatalogInput): string {
  if (input.missionId === null) {
    return 'mission:null'
  }

  return JSON.stringify({
    missionId: input.missionId,
    devices: input.devices.map((device) => ({
      id: device.device_id,
      name: device.name,
    })),
    markers: input.markers.map((marker) => ({
      id: marker.id,
      type: marker.type,
      name: marker.name,
      order: marker.display_order,
    })),
    drawings: input.drawings.map((drawing) => ({
      id: drawing.id,
      type: drawing.type,
      name: drawing.name,
      order: drawing.display_order,
    })),
    helicopters: input.helicopters.map((helicopter) => ({
      id: helicopter.id,
      slot: helicopter.slot_key,
      callSign: helicopter.call_sign,
    })),
    gpxImports: input.gpxImports.map((gpxImport) => ({
      id: gpxImport.id,
      name: gpxImport.display_name,
    })),
    measurements: (input.measurements ?? []).map((measurement) => ({
      id: measurement.id,
      label: formatNumberedMeasurementLabel(measurement),
    })),
    coverage: input.coverage,
  })
}

function upsertMetadataEntry(
  entries: readonly LayerCatalogMetadataEntry[],
  nextEntry: LayerCatalogMetadataEntry,
): readonly LayerCatalogMetadataEntry[] {
  const existingIndex = entries.findIndex((entry) => entry.nodeId === nextEntry.nodeId)
  if (existingIndex === -1) {
    return [...entries, nextEntry]
  }

  return entries.map((entry, index) => (index === existingIndex ? nextEntry : entry))
}

function buildNodeIndex(root: LayerCatalogRootNode): Map<string, LayerCatalogNode> {
  const index = new Map<string, LayerCatalogNode>()
  index.set(root.id, root)

  for (const group of root.children) {
    index.set(group.id, group)
    for (const layer of group.children) {
      index.set(layer.id, layer)
      for (const featureItem of layer.children) {
        index.set(featureItem.id, featureItem)
      }
    }
  }

  return index
}

function getChildNodeIds(node: LayerCatalogNode): readonly string[] {
  switch (node.kind) {
    case 'root':
    case 'group':
    case 'layer':
      return node.children.map((child) => child.id)
    case 'feature_item':
      return []
  }
}

function mergeChildOrder(
  currentOrder: readonly string[],
  requestedOrder: readonly string[],
): readonly string[] {
  const remaining = currentOrder.filter((nodeId) => !requestedOrder.includes(nodeId))
  return [...requestedOrder.filter((nodeId) => currentOrder.includes(nodeId)), ...remaining]
}

function assertMutableNodeKind(
  nodeKind: LayerCatalogNodeKind,
): Exclude<LayerCatalogNodeKind, 'root'> {
  if (nodeKind === 'root') {
    throw new Error('Root node metadata is not persisted.')
  }

  return nodeKind
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Layer catalog operation failed.'
}

/**
 * A catalog write finished after the catalog moved to another mission. The
 * write was saved to the mission it was made in; the open mission is untouched.
 */
export class LayerCatalogMissionChangedError extends Error {
  constructor() {
    super('The mission changed while this layer change was being saved, so it was not applied to the open mission.')
    this.name = 'LayerCatalogMissionChangedError'
  }
}
