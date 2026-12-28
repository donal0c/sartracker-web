import { useCallback, useEffect, useMemo, useReducer, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import { isOfficialMapId, type RenderableMapId } from '../../lib/map-config'
import { loadAppSettings } from '../../infrastructure/settings-store/tauri-settings-store'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../settings/settings-types'
import {
  buildFieldReadinessChecklist,
  type FieldReadinessChecklist,
} from './field-readiness-checklist'
import { readOfficialMapViewRequest, type OfficialMapViewQualification } from './official-map-view-qualification'
import { createUncheckedOfflineMapCoverage, type OfflineMapCoverage } from './offline-map-coverage'

type ChecklistState = {
  readonly settings: AppSettings
  readonly moveSeq: number
}

type ChecklistAction =
  | { readonly type: 'settings'; readonly settings: AppSettings }
  | { readonly type: 'move' }

function reducer(state: ChecklistState, action: ChecklistAction): ChecklistState {
  switch (action.type) {
    case 'settings':
      return { ...state, settings: action.settings }
    case 'move':
      return { ...state, moveSeq: state.moveSeq + 1 }
  }
}

/**
 * Provides the consolidated field-readiness checklist for the active official map.
 * Share one settings snapshot with the map banner, even during package replacement.
 */
export function useFieldReadinessChecklist(
  activeBasemapId: RenderableMapId,
  mapRef: RefObject<maplibregl.Map | null>,
  qualification: OfficialMapViewQualification | null,
  coverage: OfflineMapCoverage,
) {
  const [state, dispatch] = useReducer(reducer, {
    settings: DEFAULT_APP_SETTINGS,
    moveSeq: 0,
  })

  useEffect(() => {
    let revision = 0

    const refreshSettings = () => {
      const request = ++revision
      void loadAppSettings()
        .then((nextSettings) => {
          if (request === revision) dispatch({ type: 'settings', settings: nextSettings })
        })
        .catch(() => {
          if (request === revision) dispatch({ type: 'settings', settings: DEFAULT_APP_SETTINGS })
        })
    }

    refreshSettings()
    window.addEventListener('sartracker:settings-updated', refreshSettings)
    return () => {
      revision++
      window.removeEventListener('sartracker:settings-updated', refreshSettings)
    }
  }, [])

  const handleMoveEnd = useCallback(() => {
    dispatch({ type: 'move' })
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (map === null) return

    map.on('moveend', handleMoveEnd)
    return () => {
      map.off('moveend', handleMoveEnd)
    }
  }, [handleMoveEnd, mapRef])

  const checklist = useMemo<FieldReadinessChecklist | null>(() => {
    if (!isOfficialMapId(activeBasemapId)) {
      return null
    }

    const map = mapRef.current
    let viewBounds: { west: number; south: number; east: number; north: number } | null = null
    let viewZoom: number | undefined
    let viewUnavailableReason: string | undefined

    if (map !== null) {
      try {
        const bounds = map.getBounds()
        viewBounds = {
          west: bounds.getWest(),
          south: bounds.getSouth(),
          east: bounds.getEast(),
          north: bounds.getNorth(),
        }
        viewZoom = readOfficialMapViewRequest(activeBasemapId, map).zoom
      } catch (error) {
        viewBounds = null
        viewUnavailableReason = error instanceof Error ? error.message : 'Map view could not be checked. Reset the map and retry.'
      }
    }

    return buildFieldReadinessChecklist({
      activeMapId: activeBasemapId,
      officialMaps: state.settings.officialMaps,
      viewBounds,
      viewZoom,
      viewUnavailableReason,
      qualification,
      coverage,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBasemapId, state.settings, state.moveSeq, mapRef, qualification, coverage])

  // Never leave a stale native success beside a withdrawn field verdict.
  const stale = qualification && !checklist?.currentResult
  const rejected = coverage.status === 'complete' && checklist?.verdict !== 'ready'
  return {checklist, officialMaps: state.settings.officialMaps,
    viewCoverage: stale || rejected ? createUncheckedOfflineMapCoverage() : coverage}
}
