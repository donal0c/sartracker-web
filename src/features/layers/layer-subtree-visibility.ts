import { useCoverageFilterStore } from '../tracking/coverage-filter-store'
import { applyCoverageVisibilityForNodeIds } from './coverage-layer-visibility'
import { isCoverageNodeId } from './layer-catalog-ids'
import { findCatalogNode } from './layer-catalog-tree'
import type { LayerCatalogRootNode } from './layer-catalog-types'
import { planLayerVisibilityChange } from './layer-visibility-plan'
import { describeVisibilitySaveFailure, useLayerVisibilitySaveStore } from './layer-visibility-save-store'
import { collectSubtreeNodeIds } from './layer-visibility-service'
import { type LayerCatalogController, LayerCatalogMissionChangedError } from './start-layer-catalog-runtime'

/**
 * Shows or hides a catalog node and everything under it. Routes runtime-only
 * coverage filters away from catalog persistence.
 *
 * `revealAncestors` also switches on any hidden group or layer above the node
 * when showing it, and keeps everything else under those hidden [DON-341,
 * DON-406]. See {@link planLayerVisibilityChange}.
 *
 * The whole change is one all-or-nothing save. The map is not touched first:
 * it changes when the catalog publishes the committed rows, so a failed or
 * interrupted save leaves the map, the ticks and the saved mission in agreement.
 * Returns whether a catalog write committed.
 */
export async function setLayerSubtreeVisibility(input: {
  readonly root: LayerCatalogRootNode
  readonly controller: LayerCatalogController | null
  readonly nodeId: string | readonly string[]
  readonly visible: boolean
  readonly revealAncestors?: boolean
  /** Throws when this change no longer belongs to the open mission; run before and after the save. */
  readonly assertCurrent?: () => void
}): Promise<boolean> {
  if (typeof input.nodeId === 'string' && isCoverageNodeId(input.nodeId)) {
    const nodeIds = collectSubtreeNodeIds(input.root, input.nodeId)
    if (nodeIds.length === 0) return false
    applyCoverageVisibilityForNodeIds(
      input.root,
      nodeIds,
      input.visible,
      useCoverageFilterStore.getState(),
    )
    return false
  }
  if (input.controller === null) return false
  const changes = planLayerVisibilityChange(input.root, input.nodeId, input.visible, {
    revealAncestors: input.revealAncestors === true,
  })
  // Nothing to change (a tool opening a layer that is already shown): no save.
  if (changes.every((change) => findCatalogNode(input.root, change.nodeId)?.isVisible === change.visible)) return false
  input.assertCurrent?.()
  try {
    await input.controller.setVisibilities(changes)
  } catch (error) {
    if (error instanceof LayerCatalogMissionChangedError) throw new StaleLayerVisibilityChangeError()
    throw error
  }
  input.assertCurrent?.()
  return true
}

/**
 * A queued show or hide was dropped because the mission it was made in is no
 * longer open. Nothing is wrong with the open mission; the change is not applied.
 */
export class StaleLayerVisibilityChangeError extends Error {
  constructor() {
    super('The mission this show or hide was made in is no longer open, so it was not applied.')
    this.name = 'StaleLayerVisibilityChangeError'
  }
}

let visibilityQueue: Promise<void> = Promise.resolve()

/**
 * Runs visibility changes one at a time, each planned against the catalog as
 * last saved [DON-341]. While any is under way the shared save store counts it
 * as pending, so the panels hold their ticks still [DON-406]. A failed save is
 * recorded there in plain words and the promise rejects; a later successful
 * save clears it. A change dropped because its mission closed is not an error.
 *
 * A reveal (showing something and opening what is above it) saves hidden
 * whatever else was under those, so it must know everything already saved:
 * it waits for any catalog refresh, and is refused, with the shared note, if
 * the catalog could not be read. A hide needs no such knowledge and is sent
 * at once, so it reaches the store before anything the operator does next.
 */
export function queueLayerSubtreeVisibility(input: {
  /** The open mission's id; captured when the change is queued and checked before every step. */
  readonly readMissionId: () => string | null
  readonly readRoot: () => LayerCatalogRootNode
  readonly controller: LayerCatalogController | null
  /** Resolve a set of persisted targets against the current catalog just before the save. */
  readonly nodeId: string | ((root: LayerCatalogRootNode) => readonly string[])
  readonly visible: boolean
  readonly revealAncestors?: boolean
}): Promise<void> {
  // The queue outlives the panel, and the runtime follows whichever mission is
  // open, so a slow save must never let this change land in a later mission.
  const missionId = input.readMissionId()
  const assertCurrent = () => {
    if (input.readMissionId() !== missionId) throw new StaleLayerVisibilityChangeError()
  }
  useLayerVisibilitySaveStore.setState((state) => ({ pending: state.pending + 1 }))
  const run = visibilityQueue.then(async () => {
    assertCurrent()
    const runtimeCoverage = typeof input.nodeId === 'string' && isCoverageNodeId(input.nodeId)
    if (input.visible && input.revealAncestors === true && input.controller !== null && !runtimeCoverage) {
      const unread = await input.controller.whenRead()
      assertCurrent()
      if (unread !== null) throw new Error(unread)
    }
    const root = input.readRoot()
    const nodeId = typeof input.nodeId === 'function' ? input.nodeId(root) : input.nodeId
    return setLayerSubtreeVisibility({ ...input, root, nodeId, assertCurrent })
  }).then(
    (saved) => useLayerVisibilitySaveStore.setState((state) => ({
      pending: state.pending - 1,
      error: saved ? null : state.error,
    })),
    (error: unknown) => {
      // A save that ends after its mission closed belongs to no open mission:
      // nothing to report here, and nothing changed in the open one [DON-406].
      const stale = error instanceof StaleLayerVisibilityChangeError || input.readMissionId() !== missionId
      useLayerVisibilitySaveStore.setState((state) => stale
        ? { pending: state.pending - 1 }
        : { pending: state.pending - 1, error: { missionId, message: describeVisibilitySaveFailure(error) } })
      throw stale && !(error instanceof StaleLayerVisibilityChangeError) ? new StaleLayerVisibilityChangeError() : error
    },
  )
  visibilityQueue = run.catch(() => undefined)
  return run
}
