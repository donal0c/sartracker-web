import type { GpxTrackImport } from '../../infrastructure/mission-store/tauri-mission-store'
import type { GpxRuntimeState } from './start-gpx-runtime'
import { getEffectiveGpxTracksVisible } from '../layers/effective-overlay-visibility'
import type { LayerGroupVisibility } from '../layers/layer-visibility-store'

export type GpxMapVisibility = 'on_map' | 'group_hidden' | 'track_hidden'

/** Layer settings describe visibility only when the map actually holds the listed version. */
export function gpxProjectionWarning(
  listed: GpxTrackImport,
  projected: GpxTrackImport | undefined,
  scope: GpxRuntimeState['mapCountScope'],
): string | null {
  if (scope === 'pending') return 'Checking map. This track is not confirmed yet.'
  if (!projected || projected.mission_id !== listed.mission_id) {
    return scope === 'stale' ? 'Not drawn on map. The map did not refresh.'
      : 'Not drawn on map (see the notice on the map)'
  }
  if (projected.revision_sequence !== listed.revision_sequence || projected.content_sha256 !== listed.content_sha256) {
    return 'The map has a different version of this track. Do not rely on it.'
  }
  // The last good projection is still drawn. A matching saved version can still be shown or hidden.
  const verified = listed.revision_sequence != null && /^[a-f0-9]{64}$/iu.test(listed.content_sha256 ?? '')
    && !projected.positionUnverified
  return scope === 'stale' && !verified ? 'Map not refreshed. Check this track before relying on it.' : null
}

/**
 * Says whether an imported track is drawn on the map, from the same state the
 * map overlay uses, so the GPX panel can never disagree with the map. A track
 * listed in the panel but hidden in Layers used to look imported yet absent
 * (Eamonn, PCLinuxOS, 1 Oct) [DON-319].
 */
export function describeGpxMapVisibility(
  importId: string,
  groupVisibility: Pick<LayerGroupVisibility, 'gpxTracks'>,
  hiddenGpxImportIds: readonly string[],
): GpxMapVisibility {
  if (!getEffectiveGpxTracksVisible(groupVisibility as LayerGroupVisibility)) return 'group_hidden'
  return hiddenGpxImportIds.includes(importId) ? 'track_hidden' : 'on_map'
}
