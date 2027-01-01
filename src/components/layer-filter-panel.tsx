import { lazy, useEffect, useMemo, useState } from 'react'
import { LazyScreenBoundary } from './lazy-screen-boundary'

import { useLayerCatalogStore } from '../features/layers/layer-catalog-store'
import type { LayerCatalogNode } from '../features/layers/layer-catalog-tree'
import {
  collectAllExpandableNodeIds,
  filterCatalogTree,
  filterHiddenNodes,
  findCatalogNode,
  getNodeChildren,
  getSiblingNodeIds,
  hasNodeChildren,
} from '../features/layers/layer-catalog-tree'
import {
  buildLayerInspectionRows,
  getLayerNodeCountLabel,
  getLayerVisibilityCheckboxState,
  toLayerTreeTestId,
} from '../features/layers/layer-panel-model'
import { useLayerTreeUiStore } from '../features/layers/layer-tree-ui-store'
import { queueLayerSubtreeVisibility } from '../features/layers/layer-subtree-visibility'
import { selectVisibilitySaveError, useLayerVisibilitySaveStore } from '../features/layers/layer-visibility-save-store'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { useMeasurementStore } from '../features/measurements/measurement-store'
import { useTrackingStyleStore } from '../features/tracking/tracking-style-store'
import { useMissionStore } from '../features/mission/mission-store'
import { useTrackingStore } from '../features/tracking/tracking-store'
import { COVERAGE_GROUP_NODE_ID, isCoverageNodeId, TRACKING_GROUP_NODE_ID } from '../features/layers/layer-catalog-ids'

const MissionSearchDays = lazy(async () => ({ default: (await import('./search-day-controls')).MissionSearchDays }))

/**
 * Renders the operational layer tree and feature inspection workspace.
 */
export function LayerFilterPanel({ onCollapseWorkspace, collapseDisabledReason = null, variant = 'standard' }: { readonly onCollapseWorkspace?: () => void; readonly collapseDisabledReason?: string | null; readonly variant?: 'standard' | 'simplified' } = {}) {
  const simplified = variant === 'simplified'
  const root = useLayerCatalogStore((state) => state.root)
  const selectedNodeId = useLayerCatalogStore((state) => state.selectedNodeId)
  const catalogController = useLayerCatalogStore((state) => state.controller)
  const catalogLoading = useLayerCatalogStore((state) => state.loading)
  const catalogError = useLayerCatalogStore((state) => state.error)
  const panelExpanded = useLayerTreeUiStore((state) => state.panelExpanded)
  const searchQuery = useLayerTreeUiStore((state) => state.searchQuery)
  const expandedNodeIds = useLayerTreeUiStore((state) => state.expandedNodeIds)
  const setPanelExpanded = useLayerTreeUiStore((state) => state.setPanelExpanded)
  const setSearchQuery = useLayerTreeUiStore((state) => state.setSearchQuery)
  const toggleNodeExpanded = useLayerTreeUiStore((state) => state.toggleNodeExpanded)
  const setNodeExpanded = useLayerTreeUiStore((state) => state.setNodeExpanded)
  const resetExpandedNodeIds = useLayerTreeUiStore((state) => state.resetExpandedNodeIds)
  const showHidden = useLayerTreeUiStore((state) => state.showHidden)
  const setShowHidden = useLayerTreeUiStore((state) => state.setShowHidden)
  const trackingSnapshot = useTrackingStore((state) => state.snapshot)
  const dotsOnly = useTrackingStyleStore((state) => state.breadcrumbTrailMode === 'dots')
  const measurements = useMeasurementStore((state) => state.measurements)
  const openMissionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const peopleAvailable = useMissionStore((state) => state.phase === 'active' || state.phase === 'paused')
  const visibilityError = useLayerVisibilitySaveStore(selectVisibilitySaveError(openMissionId))
  const visibilitySaving = useLayerVisibilitySaveStore((state) => state.pending > 0)

  /**
   * Shows or hides a tree node the same way People does: one saved change at a
   * time, and switching an item on also switches on the hidden layer above it,
   * so after all areas off one area can be shown on its own [DON-406]. The
   * ticks are held still until the save commits; a failure is reported by the
   * shared save store, which this panel shows.
   */
  const setNodeVisible = (nodeId: string, visible: boolean) => {
    queueLayerSubtreeVisibility({
      readMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
      readRoot: () => useLayerCatalogStore.getState().root,
      controller: catalogController,
      nodeId,
      visible,
      revealAncestors: true,
    }).catch(() => undefined)
  }

  const filteredRoot = useMemo(() => {
    const searched = filterCatalogTree(root, searchQuery)
    // The simplified always lists hidden items, unticked, so they can be switched back on.
    const shown = showHidden || simplified ? searched : filterHiddenNodes(searched)
    // In the simplified workspace, Tracking lives in the People panel, so it is not listed twice.
    return simplified ? { ...shown, children: shown.children.filter((group) => group.id !== TRACKING_GROUP_NODE_ID) } : shown
  }, [root, searchQuery, showHidden, simplified])
  const selectedNode = useMemo(
    () => findCatalogNode(root, selectedNodeId),
    [root, selectedNodeId],
  )

  useEffect(() => {
    if (searchQuery.trim() === '') {
      return
    }

    for (const group of filteredRoot.children) {
      setNodeExpanded(group.id, true)
      for (const layer of group.children) {
        setNodeExpanded(layer.id, true)
      }
    }
  }, [filteredRoot, searchQuery, setNodeExpanded])

  return (
    <section
      className={simplified ? 'flex min-h-0 flex-1 flex-col text-sm' : 'sar-panel flex min-h-0 flex-1 flex-col p-4 text-sm'}
      data-testid="layer-panel"
    >
      {simplified ? null : <div className="mb-4 flex items-center justify-between gap-3 border-b border-[var(--sar-line)] pb-3">
        <div>
          <h3 className="sar-section-label text-amber-300">
            Layer Workspace
          </h3>
          <p className="mt-1 text-[11px] uppercase tracking-[0.12em] text-stone-300">
            visibility and inspection
          </p>
        </div>
        <button
          className="sar-button px-3 py-1.5 text-xs font-bold uppercase tracking-[0.08em]"
          data-testid="layer-panel-toggle"
          disabled={collapseDisabledReason !== null}
          title={collapseDisabledReason ?? 'Hide the right workspace without changing layers'}
          onClick={() => onCollapseWorkspace ? onCollapseWorkspace() : setPanelExpanded(!panelExpanded)}
          type="button"
        >
          {onCollapseWorkspace || panelExpanded ? 'Collapse' : 'Expand'}
        </button>
      </div>}

      {collapseDisabledReason !== null && <p className="mb-3 text-xs text-amber-200">{collapseDisabledReason}</p>}

      {simplified || onCollapseWorkspace || panelExpanded ? (
        <div className={`flex min-h-0 flex-1 flex-col ${simplified ? 'gap-2' : 'gap-4'}`}>
          <input
            className="sar-input w-full px-3 py-2 text-xs"
            data-testid="layer-tree-search"
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={simplified ? 'Find a layer' : 'Search layers and features...'}
            value={searchQuery}
          />

          {simplified ? null : <div className="flex flex-wrap items-center gap-2">
            <label
              className="sar-toggle flex items-center gap-2 px-2.5 py-1.5 text-xs font-semibold text-stone-200"
              data-testid="layer-show-hidden-toggle"
            >
              <input
                checked={showHidden}
                className="h-5 w-5 rounded border-stone-600 bg-stone-950 text-amber-500 focus:ring-amber-500/30"
                onChange={(event) => setShowHidden(event.target.checked)}
                type="checkbox"
              />
              Show Hidden
            </label>
            <button
              className="sar-button px-2 py-1 text-[11px] font-semibold"
              data-testid="layer-expand-all-btn"
              onClick={() => resetExpandedNodeIds(collectAllExpandableNodeIds(root))}
              type="button"
            >
              Expand All
            </button>
            <button
              className="sar-button px-2 py-1 text-[11px] font-semibold"
              data-testid="layer-collapse-all-btn"
              onClick={() => resetExpandedNodeIds([])}
              type="button"
            >
              Collapse All
            </button>
            <button
              className="sar-button px-2 py-1 text-[11px] font-semibold"
              data-testid="layer-refresh-btn"
              onClick={() => void catalogController?.forceRefresh()}
              type="button"
            >
              Refresh
            </button>
          </div>}

          {(!simplified || !peopleAvailable) && dotsOnly && findCatalogNode(root, COVERAGE_GROUP_NODE_ID) !== null && (
            <p className="my-2 text-xs text-stone-300">
              {simplified ? 'Earlier tracks' : 'Mission history'} is hidden in Breadcrumb dots. Its filters apply when you return to Solid line.
            </p>
          )}
          {visibilityError === null ? null : (
            <p className="sar-inline-alert p-2 text-[13px] text-amber-100" data-testid="layer-visibility-error" role="alert">
              {visibilityError}
            </p>
          )}

          {/* A failed read of the layer list stays on screen with a way to try again [DON-406]. */}
          {catalogError ? (
            <div className="sar-inline-alert p-2 text-[13px] text-amber-100" data-testid="layer-tree-error" role="alert">
              <p>{catalogError}</p>
              <button
                className="sar-button mt-2 px-2 py-1 text-[11px] font-semibold"
                data-testid="layer-tree-retry-btn"
                onClick={() => void catalogController?.forceRefresh()}
                type="button"
              >
                Retry
              </button>
            </div>
          ) : null}

          <div className={simplified ? 'flex min-h-[6rem] flex-1 flex-col' : 'sar-module flex min-h-[12rem] flex-1 flex-col'}>
            {simplified ? null : <div className="flex-shrink-0 border-b border-stone-800/60 px-3 py-2">
              <p className="sar-section-label">
                Layer Tree
              </p>
            </div>}

            <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2" data-testid="layer-tree">
              {simplified && peopleAvailable && (
                <div className="mb-2 space-y-1 px-2 text-[13px] leading-snug text-stone-300" data-testid="layer-tracking-guidance">
                  <p>In <strong>People</strong>, tick Location or Trail beside a name. For dots or lines, use <strong>People → All devices → Breadcrumb Display</strong>.</p>
                  {findCatalogNode(root, COVERAGE_GROUP_NODE_ID) !== null && (
                    <p><strong>Earlier tracks</strong> {dotsOnly
                      ? 'is hidden in Breadcrumb dots. Your filters apply again in Solid line.'
                      : '→ Outings filters only the purple history line. Saved positions stay intact.'}</p>
                  )}
                </div>
              )}
              {openMissionId && <LazyScreenBoundary screen="Search days"><MissionSearchDays missionId={openMissionId} /></LazyScreenBoundary>}
              {catalogLoading && filteredRoot.children.length === 0 ? (
                <EmptyState message="Syncing layer catalog..." />
              ) : filteredRoot.children.length === 0 ? (
                <EmptyState message="No catalog nodes match the current filter." />
              ) : (
                <>
                  {catalogLoading ? (
                    <p
                      className="mb-2 rounded border border-stone-700 bg-stone-950/50 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-stone-300"
                      data-testid="layer-tree-refreshing"
                    >
                      Syncing layer catalog...
                    </p>
                  ) : null}
                  {filteredRoot.children.map((node) => (
                    <TreeNodeRow
                      controller={catalogController}
                      depth={0}
                      expandedNodeIds={expandedNodeIds}
                      key={node.id}
                      measurementCount={measurements.length}
                      onSelect={catalogController?.selectNode ?? (() => undefined)}
                      onSetVisible={setNodeVisible}
                      saving={visibilitySaving}
                      simplified={simplified}
                      root={root}
                      selectedNodeId={selectedNodeId}
                      toggleNodeExpanded={toggleNodeExpanded}
                      trackingBreadcrumbCount={trackingSnapshot.breadcrumbs.length}
                      node={node}
                    />
                  ))}
                </>
              )}
            </div>
          </div>

          {simplified && selectedNode === null ? null : simplified && hasNodeChildren(selectedNode ?? root) ? null : <>
          {simplified ? <button className="ws-close self-end" data-testid="ws-layer-details-close" onClick={() => catalogController?.selectNode(null)} type="button">Close details</button> : null}
          <LayerInspector
            controller={catalogController}
            key={selectedNode?.id ?? 'empty'}
            measurementCount={measurements.length}
            root={root}
            selectedNode={selectedNode}
            trackingDeviceCount={trackingSnapshot.devices.length}
            trackingBreadcrumbCount={trackingSnapshot.breadcrumbs.length}
          /></>}
        </div>
      ) : null}
    </section>
  )
}

function TreeNodeRow(props: {
  readonly node: LayerCatalogNode
  readonly root: ReturnType<typeof useLayerCatalogStore.getState>['root']
  readonly controller: ReturnType<typeof useLayerCatalogStore.getState>['controller']
  readonly selectedNodeId: string | null
  readonly expandedNodeIds: readonly string[]
  readonly depth: number
  readonly toggleNodeExpanded: (nodeId: string) => void
  readonly onSelect: (nodeId: string | null) => void
  readonly onSetVisible: (nodeId: string, visible: boolean) => void
  /** A show/hide save is under way; ticks are held still until it commits. */
  readonly saving: boolean
  readonly trackingBreadcrumbCount: number
  readonly measurementCount: number
  readonly simplified?: boolean
}) {
  const isExpanded = props.expandedNodeIds.includes(props.node.id)
  const children = getNodeChildren(props.node)
  const childCount = getLayerNodeCountLabel(
    props.node,
    {
      trackingBreadcrumbCount: props.trackingBreadcrumbCount,
      measurementCount: props.measurementCount,
    },
  )
  const rowSelected = props.selectedNodeId === props.node.id
  const visibilityCheckbox = getLayerVisibilityCheckboxState(findCatalogNode(props.root, props.node.id) ?? props.node, props.root)

  return (
    <div data-testid={`layer-branch-${toLayerTreeTestId(props.node.id)}`}>
      <div
        className={`sar-tree-row mb-1 flex items-center gap-2.5 px-2 py-2 text-sm transition-colors ${
          rowSelected ? 'sar-tree-row-active' : 'text-stone-200'
        }`}
        data-testid={`layer-row-${toLayerTreeTestId(props.node.id)}`}
        style={{ paddingLeft: `${props.depth * 16 + 8}px` }}
      >
        {hasNodeChildren(props.node) ? (
          <button
            className="h-6 w-6 flex-shrink-0 text-stone-200 hover:text-amber-200"
            data-testid={`layer-expand-${toLayerTreeTestId(props.node.id)}`}
            onClick={() => props.toggleNodeExpanded(props.node.id)}
            type="button"
          >
            {isExpanded ? '▾' : '▸'}
          </button>
        ) : (
          <span className="h-6 w-6 flex-shrink-0 text-center text-stone-400">•</span>
        )}

        {props.node.kind !== 'root' ? (
          <input
            checked={visibilityCheckbox.checked}
            aria-checked={visibilityCheckbox.mixed ? 'mixed' : visibilityCheckbox.checked}
            ref={(input) => { if (input !== null) input.indeterminate = visibilityCheckbox.mixed }}
            className="h-5 w-5 flex-shrink-0 rounded border-stone-600 bg-stone-950 text-amber-500 focus:ring-amber-500/30"
            data-testid={`layer-visibility-${toLayerTreeTestId(props.node.id)}`}
            disabled={props.saving}
            onChange={(event) => props.onSetVisible(props.node.id, event.target.checked)}
            type="checkbox"
          />
        ) : null}

        <button
          className="min-w-0 flex-1 truncate text-left"
          data-testid={`layer-select-${toLayerTreeTestId(props.node.id)}`}
          onClick={() => {
            // Simplified: a heading just opens; only an actual item opens its details.
            if (props.simplified === true && hasNodeChildren(props.node)) props.toggleNodeExpanded(props.node.id)
            else props.onSelect(props.node.id)
          }}
          type="button"
        >
          <span className="truncate font-medium">{props.simplified === true && props.node.id === COVERAGE_GROUP_NODE_ID ? 'Earlier tracks' : props.node.displayLabel}</span>
        </button>

        {props.simplified === true && (props.depth === 0 || childCount === '0') ? null : <span className="min-w-[2rem] text-right font-mono text-[11px] text-stone-300">
          {childCount}
        </span>}
      </div>

      {isExpanded
        ? children.map((child) => (
            <TreeNodeRow
              controller={props.controller}
              depth={props.depth + 1}
              expandedNodeIds={props.expandedNodeIds}
              key={child.id}
              measurementCount={props.measurementCount}
              node={child}
              onSelect={props.onSelect}
              onSetVisible={props.onSetVisible}
              saving={props.saving}
              root={props.root}
              selectedNodeId={props.selectedNodeId}
              toggleNodeExpanded={props.toggleNodeExpanded}
              trackingBreadcrumbCount={props.trackingBreadcrumbCount}
              simplified={props.simplified === true}
            />
          ))
        : null}
    </div>
  )
}

function LayerInspector(props: {
  readonly root: ReturnType<typeof useLayerCatalogStore.getState>['root']
  readonly selectedNode: LayerCatalogNode | null
  readonly controller: ReturnType<typeof useLayerCatalogStore.getState>['controller']
  readonly trackingDeviceCount: number
  readonly trackingBreadcrumbCount: number
  readonly measurementCount: number
}) {
  const selectedNode = props.selectedNode
  const [aliasDraft, setAliasDraft] = useState(selectedNode?.alias ?? '')
  const drawingController = useDrawingStore((state) => state.controller)

  if (selectedNode === null) {
    return <EmptyState message="Select a layer or feature from the tree above to inspect its properties." testId="layer-inspector-empty" />
  }

  const siblings = getSiblingNodeIds(props.root, selectedNode.id)
  const selectedIndex = siblings.indexOf(selectedNode.id)
  const canMoveUp = selectedIndex > 0
  const canMoveDown = selectedIndex !== -1 && selectedIndex < siblings.length - 1
  const runtimeOnlyCoverage = isCoverageNodeId(selectedNode.id)
  const editableDrawingId =
    selectedNode.kind === 'feature_item' && selectedNode.entity?.type === 'drawing'
      ? selectedNode.entity.drawing.id
      : null
  const inspectionRows = buildLayerInspectionRows(
    selectedNode,
    {
      trackingDeviceCount: props.trackingDeviceCount,
      trackingBreadcrumbCount: props.trackingBreadcrumbCount,
      measurementCount: props.measurementCount,
    },
  )

  return (
    <div
      className="sar-module flex-shrink-0 p-4"
      data-testid="layer-inspector"
    >
      <div className="min-w-0">
        <p className="sar-section-label">
          Selected Layer
        </p>
        <h4
          className="mt-1 truncate font-mono text-sm font-bold text-stone-100"
          data-testid="layer-inspector-title"
        >
          {selectedNode.displayLabel}
        </h4>
        <p className="mt-1 text-[11px] font-semibold uppercase tracking-wider text-stone-300">
          {selectedNode.kind.replace('_', ' ')}
        </p>
      </div>

      {selectedNode.kind !== 'root' && !runtimeOnlyCoverage ? (
        <div className="mt-4 grid gap-3">
          <label className="grid gap-1">
            <span className="text-[11px] font-medium text-stone-300">
              Alias
            </span>
            <div className="flex flex-wrap gap-2">
              <input
                className="sar-input min-w-40 flex-1 px-3 py-2 text-xs"
                data-testid="layer-alias-input"
                onChange={(event) => setAliasDraft(event.target.value)}
                value={aliasDraft}
              />
              <button
                className="sar-button px-3 py-2 text-[11px] font-semibold"
                data-testid="layer-alias-save"
                onClick={() =>
                  void props.controller?.renameNode(
                    selectedNode.id,
                    aliasDraft.trim() === '' ? null : aliasDraft.trim(),
                  )
                }
                type="button"
              >
                Save
              </button>
              <button
                className="sar-button px-3 py-2 text-[11px] font-semibold"
                data-testid="layer-alias-clear"
                onClick={() => {
                  setAliasDraft('')
                  void props.controller?.renameNode(selectedNode.id, null)
                }}
                type="button"
              >
                Clear
              </button>
            </div>
          </label>

          <div className="flex gap-2">
            {editableDrawingId !== null ? (
              <button
                className="sar-button px-3 py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
                data-testid="layer-edit-drawing-btn"
                disabled={drawingController === null}
                onClick={() => drawingController?.beginEdit(editableDrawingId)}
                type="button"
              >
                Edit Drawing
              </button>
            ) : null}
            <button
              className="sar-button px-3 py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
              data-testid="layer-move-up"
              disabled={!canMoveUp}
              onClick={() =>
                void reorderNodeRelative(
                  props.root,
                  props.controller,
                  selectedNode.id,
                  -1,
                )
              }
              type="button"
            >
              Move Up
            </button>
            <button
              className="sar-button px-3 py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
              data-testid="layer-move-down"
              disabled={!canMoveDown}
              onClick={() =>
                void reorderNodeRelative(
                  props.root,
                  props.controller,
                  selectedNode.id,
                  1,
                )
              }
              type="button"
            >
              Move Down
            </button>
          </div>
        </div>
      ) : runtimeOnlyCoverage ? (
        <p className="mt-4 text-xs text-stone-300" data-testid="coverage-filter-explanation">
          This filters the saved history line only. It does not hide breadcrumb dots or live positions, or change mission evidence.
        </p>
      ) : null}

      {inspectionRows.length > 0 ? (
        <details className="mt-4">
          <summary className="sar-section-label cursor-pointer select-none text-[11px] text-stone-400 hover:text-stone-200">
            Details
          </summary>
          <div className="sar-readout mt-2 p-3">
            <dl className="space-y-2" data-testid="layer-inspector-details">
              {inspectionRows.map((row) => (
                <div className="flex items-start justify-between gap-4 text-xs" key={row.label}>
                  <dt className="text-stone-300">{row.label}</dt>
                  <dd className="text-right font-mono text-stone-200">{row.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </details>
      ) : null}
    </div>
  )
}

async function reorderNodeRelative(
  root: ReturnType<typeof useLayerCatalogStore.getState>['root'],
  controller: ReturnType<typeof useLayerCatalogStore.getState>['controller'],
  nodeId: string,
  direction: -1 | 1,
): Promise<void> {
  if (controller === null) {
    return
  }

  const node = findCatalogNode(root, nodeId)
  if (node === null || node.parentId === null) {
    return
  }

  const siblings = [...getSiblingNodeIds(root, nodeId)]
  const currentIndex = siblings.indexOf(nodeId)
  const targetIndex = currentIndex + direction
  if (currentIndex === -1 || targetIndex < 0 || targetIndex >= siblings.length) {
    return
  }

  ;[siblings[currentIndex], siblings[targetIndex]] = [
    siblings[targetIndex]!,
    siblings[currentIndex]!,
  ]

  await controller.reorderNode(node.parentId, siblings)
}

function EmptyState(props: { readonly message: string; readonly testId?: string }) {
  return (
    <div
      className="rounded-lg border border-dashed border-stone-600 bg-stone-950/30 px-3 py-2 text-xs font-medium italic text-stone-300"
      data-testid={props.testId}
    >
      {props.message}
    </div>
  )
}
