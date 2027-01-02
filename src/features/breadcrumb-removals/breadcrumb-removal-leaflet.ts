import type { BreadcrumbRemovalPreview, BreadcrumbRemovalState } from '../../infrastructure/mission-store/tauri-mission-store'
import { LeafletDotHistory } from '../map/leaflet-dot-history'
import type { DotBlock } from '../tracking/exact-dot-history'

const PREVIEW = 'preview'
const REMOVED = 'removed'
const COLORS = { [PREVIEW]: '#f43f5e', [REMOVED]: '#a8a29e' }

/**
 * The preview and the removed breadcrumbs on the fallback map, drawn as tiles
 * so a large choice stays quick. Sits below every current position.
 */
export function createRemovalHighlightLayer(
  preview: BreadcrumbRemovalPreview | null,
  removed: BreadcrumbRemovalState | null,
): LeafletDotHistory | null {
  const blocks: DotBlock[] = []
  for (const device of removed?.devices ?? []) if (device.xy.length) blocks.push({ device: REMOVED, before: true, xy: device.xy })
  if (preview?.xy.length) blocks.push({ device: PREVIEW, before: true, xy: preview.xy })
  if (blocks.length === 0) return null
  const layer = new LeafletDotHistory(blocks, 5, COLORS)
  // Above the recorded dots it marks.
  layer.setZIndex(1)
  return layer
}
