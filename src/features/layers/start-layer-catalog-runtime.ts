import type {
  Drawing,
  GpxTrackImport,
  Helicopter,
  Marker,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { Measurement } from '../measurements/measurement-types'
import type { NormalizedTrackingDevice } from '../tracking/tracking-types'
import { buildLayerCatalogTree } from './layer-catalog-builder'
import { getDescendantNodeIds, type LayerCatalogNode } from './layer-catalog-tree'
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

/**
 * A group or layer a change switches on, with every node that was under it
 * when the change was planned. Anything else found under it once the change
 * is committed arrived during the save; it is saved hidden before the catalog
 * is shown, so it is never drawn by inheriting the newly opened group [DON-406].
 */
export type LayerVisibilityOpened = { readonly nodeId: string; readonly knownNodeIds: readonly string[] }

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
  readonly selectNode: (nodeId: string | null) => void
  readonly renameNode: (nodeId: string, alias: string | null) => Promise<void>
  readonly setNodeVisibility: (nodeId: string, visible: boolean) => Promise<void>
  readonly setNodeVisibilities: (nodeIds: readonly string[], visible: boolean) => Promise<void>
  /**
   * Saves every change as one all-or-nothing write. The catalog (and so the
   * map) changes only after it is committed, and only to what was committed.
   */
  readonly setVisibilities: (
    changes: readonly LayerVisibilityChange[],
    options?: { readonly opened?: readonly LayerVisibilityOpened[] },
  ) => Promise<void>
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

  publishRuntime()

  return {
    refreshCatalog: async (input) => {
      if (missionId !== input.missionId) {
        missionGeneration += 1
        latestRefreshRequestId += 1
        metadataEntries = []
        root = createEmptyLayerCatalogTree().root
        nodeIndex = buildNodeIndex(root)
        selectedNodeId = null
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
      error = null

      if (missionId === null) {
        metadataEntries = []
        root = createEmptyLayerCatalogTree().root
        nodeIndex = buildNodeIndex(root)
        selectedNodeId = null
        loading = false
        lastPublishedInputSignature = null
        publishRuntime()
        return
      }

      const inputSignature = buildRefreshInputSignature(input)
      if (inputSignature === lastPublishedInputSignature) {
        return
      }

      const requestId = ++latestRefreshRequestId
      const invalidationVersionAtStart = refreshInvalidationVersion
      loading = true
      publishRuntime()
      try {
        const nextMetadataEntries = await dependencies.layerCatalogStore.listMetadata(missionId)
        if (
          requestId !== latestRefreshRequestId ||
          invalidationVersionAtStart !== refreshInvalidationVersion
        ) {
          return
        }
        metadataEntries = nextMetadataEntries
        lastPublishedInputSignature = inputSignature
        rebuild()
      } catch (runtimeError) {
        if (requestId !== latestRefreshRequestId || invalidationVersionAtStart !== refreshInvalidationVersion) return
        loading = false
        error = toErrorMessage(runtimeError)
        publishRuntime()
        throw runtimeError
      }
    },
    forceRefresh: async () => {
      if (missionId === null) {
        return
      }

      loading = true
      error = null
      publishRuntime()
      const requestId = ++latestRefreshRequestId
      const invalidationVersionAtStart = refreshInvalidationVersion
      try {
        const nextMetadataEntries = await dependencies.layerCatalogStore.listMetadata(missionId)
        if (
          requestId !== latestRefreshRequestId ||
          invalidationVersionAtStart !== refreshInvalidationVersion
        ) {
          return
        }
        metadataEntries = nextMetadataEntries
        lastPublishedInputSignature = buildRefreshInputSignature({
          missionId,
          devices: lastDevices,
          markers: lastMarkers,
          drawings: lastDrawings,
          helicopters: lastHelicopters,
          gpxImports: lastGpxImports,
          measurements: lastMeasurements,
          ...(lastCoverage === undefined ? {} : { coverage: lastCoverage }),
        })
        rebuild()
      } catch (runtimeError) {
        if (requestId !== latestRefreshRequestId || invalidationVersionAtStart !== refreshInvalidationVersion) return
        loading = false
        error = toErrorMessage(runtimeError)
        publishRuntime()
      }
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
    setVisibilities: async (changes, options = {}) => {
      await persistPatches(changes.map(({ nodeId, visible }) => ({ nodeId, change: { isVisible: visible } })), options.opened ?? [])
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
   * write commits, so a failed write leaves the catalog and map as saved.
   *
   * For each node in `opened`, anything now under it that was not there when
   * the change was planned (a track or person that arrived during the save) is
   * saved hidden in a second all-or-nothing write before anything is published.
   * If that second write fails, the catalog shows what is committed and the
   * failure is thrown, so the operator is told.
   */
  async function persistPatches(
    changes: readonly {
      readonly nodeId: string
      readonly change: Pick<LayerCatalogMetadataPatch, 'isVisible' | 'alias' | 'displayOrder'>
    }[],
    opened: readonly LayerVisibilityOpened[] = [],
  ): Promise<void> {
    if (changes.length === 0) return
    refreshInvalidationVersion += 1
    const missionId = assertMissionId()
    const generationAtStart = missionGeneration
    const write = async (
      lookup: (nodeId: string) => LayerCatalogNode,
      rows: typeof changes,
    ): Promise<void> => {
      const patches = rows.map(({ nodeId, change }): LayerCatalogMetadataPatch => {
        const node = lookup(nodeId)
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
      metadataEntries = committed.reduce(
        (currentEntries, nextEntry) => upsertMetadataEntry(currentEntries, nextEntry),
        metadataEntries,
      )
    }
    await write(requireNode, changes)

    let arrivalFailure: unknown = null
    const seen = opened.map((item) => ({ nodeId: item.nodeId, known: new Set(item.knownNodeIds) }))
    for (let round = 0; round < 3 && seen.length > 0; round += 1) {
      const candidateIndex = buildNodeIndex(buildRoot())
      const arrivals = [...new Set(seen.flatMap(({ nodeId, known }) => {
        const node = candidateIndex.get(nodeId)
        if (node === undefined) return []
        return getDescendantNodeIds(node).filter((id) => !known.has(id) && candidateIndex.get(id)?.isVisible === true)
      }))]
      if (arrivals.length === 0) break
      for (const item of seen) for (const id of arrivals) item.known.add(id)
      try {
        await write(
          (nodeId) => candidateIndex.get(nodeId) ?? requireNode(nodeId),
          arrivals.map((nodeId) => ({ nodeId, change: { isVisible: false } })),
        )
      } catch (arrivalError) {
        if (arrivalError instanceof LayerCatalogMissionChangedError) throw arrivalError
        arrivalFailure = arrivalError
        break
      }
    }
    rebuild()
    if (arrivalFailure !== null) {
      throw new Error(`Something added to the map while this was saving could not be kept hidden, so it is shown (${toErrorMessage(arrivalFailure)})`)
    }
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

  function rebuild(): void {
    root = buildRoot()
    nodeIndex = buildNodeIndex(root)
    loading = false
    error = null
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
      label: measurement.label,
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
