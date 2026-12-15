/** Width of an open docked workspace panel; the map row is padded by it (DON-368). */
export const DOCKED_PANEL_WIDTH_VAR = '--sar-docked-panel-width'

/** Oldest first. Only the last dock is visible and owns Escape. */
const dockedPanels: { panel: HTMLElement; labelledBy: string; side: 'left' | 'right' }[] = []

/** Reserve the visible dock's actual width on its side before the map camera moves. */
function updateDock(): void {
  const root = document.documentElement
  const active = dockedPanels.at(-1)
  for (const entry of dockedPanels) {
    entry.panel.inert = entry !== active
    entry.panel.style.visibility = entry === active ? '' : 'hidden'
  }
  if (!active) {
    root.style.removeProperty(DOCKED_PANEL_WIDTH_VAR)
    delete root.dataset.dockSide
    return
  }
  root.dataset.dockSide = active.side
  root.style.setProperty(DOCKED_PANEL_WIDTH_VAR, `${active.panel.getBoundingClientRect().width}px`)
}

/** Keep the previous dock mounted with its filters and selection until the top one closes. */
export function registerDock(panel: HTMLElement, labelledBy: string, side: 'left' | 'right'): () => void {
  const entry = { panel, labelledBy, side }
  dockedPanels.push(entry)
  updateDock()
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateDock)
  observer?.observe(panel)
  return () => {
    const index = dockedPanels.indexOf(entry)
    if (index < 0) return
    observer?.disconnect()
    dockedPanels.splice(index, 1)
    panel.style.removeProperty('visibility')
    panel.inert = false
    updateDock()
  }
}

/** Reopening a dock from People or More brings it forward without resetting either window. */
export function showExistingDock(labelledBy: string): void {
  const entry = dockedPanels.find((dock) => dock.labelledBy === labelledBy)
  if (entry && entry !== dockedPanels.at(-1)) {
    dockedPanels.splice(dockedPanels.indexOf(entry), 1)
    dockedPanels.push(entry)
    updateDock()
  }
}

/** Escape belongs to the visible dock, regardless of which control has focus. */
export function isActiveDock(panel: HTMLElement | null): boolean {
  return dockedPanels.at(-1)?.panel === panel
}
