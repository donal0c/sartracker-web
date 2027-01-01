import { useEffect, useRef, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import {
  getEffectiveMarkerTypeVisibility,
  getEffectiveTrackingVisible,
} from '../layers/effective-overlay-visibility'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { useMarkerStore } from '../markers/marker-store'
import { useVisibleDayItems } from '../outings/day-items'
import { syncMarkerOverlay } from '../markers/sync-marker-overlay'
import { useMissionStore } from '../mission/mission-store'
import { syncTrackingOverlay } from '../tracking/sync-tracking-overlay'
import { useTrackingStylePreferences } from '../tracking/tracking-style-store'
import { useMapDots, useTrailSnapshot } from './use-trail-snapshot'
import { useTrackingMapUpdateStore } from '../tracking/tracking-map-update-store'
import { useWithheldTrails } from '../tracking/suspect-fixes'
import { useCoverageStore } from '../tracking/coverage-store'
import {
  isCoverageOverlayAttached,
  selectCoverageOverlaySyncInputs,
  syncCoverageOverlay,
} from '../tracking/sync-coverage-overlay'
import {
  selectCoverageChunkKeys,
  useCoverageFilterStore,
} from '../tracking/coverage-filter-store'
import type { RenderableMapId } from '../../lib/map-config'
import type { CoverageManifest } from '../../infrastructure/mission-store/tauri-mission-store'
import { useStationaryAttentionStore } from '../tracking/stationary-attention-store'
import { registerMapOverlaySync } from './register-map-overlay-sync'
import { clearTrackingVisibleOnMap, reportTrackingVisibleOnMap } from './tracking-visibility-report'

type UseMapOverlaysOptions = {
  readonly activeBasemapId: RenderableMapId
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
}

const EMPTY_TRACKING_SNAPSHOT: ReturnType<typeof useTrailSnapshot> = {
  devices: [],
  positions: [],
  breadcrumbs: [],
}

/**
 * Keeps tracking and marker overlays synchronized with the current map style.
 */
export function useMapOverlays(options: UseMapOverlaysOptions): void {
  const trackingSnapshot = useTrailSnapshot()
  // A rejected tracking update resyncs straight away rather than waiting for
  // the next poll; only the change to failed triggers it, so a map that keeps
  // rejecting is not retried in a loop [DON-357].
  const trackingMapUpdateFailed = useTrackingMapUpdateStore((state) => state.failure !== null)
  const groupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const hiddenDeviceIds = useLayerVisibilityStore((state) => state.hiddenDeviceIds)
  const hiddenBreadcrumbDeviceIds = useLayerVisibilityStore((state) => state.hiddenBreadcrumbDeviceIds)
  const breadcrumbsVisible = useLayerVisibilityStore((state) => state.breadcrumbsVisible)
  const markerTypeVisibility = useLayerVisibilityStore((state) => state.markerTypeVisibility)
  const hiddenMarkerIds = useLayerVisibilityStore((state) => state.hiddenMarkerIds)
  const markerState = useVisibleDayItems(useMarkerStore((state) => state.markers))
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const trackingStyle = useTrackingStylePreferences()
  const exactBreadcrumbDotState = useMapDots(trackingSnapshot)
  const attentionByDevice = useStationaryAttentionStore((state) => state.byDevice)
  const coverageState = useCoverageStore((state) => state.state)
  const withheldTrails = useWithheldTrails(coverageState)
  const coverageController = useCoverageStore((state) => state.controller)
  const omittedCoverageDeviceIds = useCoverageFilterStore((state) => state.omittedDeviceIds)
  const omittedCoveragePeriodKeys = useCoverageFilterStore((state) => state.omittedPeriodKeys)
  const dayOmissions = useCoverageFilterStore(state => state.dayOmissions)
  // Only the catalog and the selected keys decide what the map draws; other
  // coverage churn must not restart an in-flight source load [DON-338 REN-3].
  const coverageSyncInputs = selectCoverageOverlaySyncInputs(coverageState, missionId, {
    dayOmissions,
    omittedDeviceIds: omittedCoverageDeviceIds,
    omittedPeriodKeys: omittedCoveragePeriodKeys,
  })
  const coverageCatalog = coverageSyncInputs.catalog
  const coverageSelectionSignature = coverageSyncInputs.selectionSignature
  const latestCoverageManifest = useRef<CoverageManifest | null>(null)
  useEffect(() => {
    latestCoverageManifest.current = coverageState.status !== 'inactive' &&
      coverageState.missionId === missionId
      ? coverageState.manifest
      : null
  }, [coverageState, missionId])

  useEffect(() => {
    const map = options.mapRef.current

    if (map === null) {
      return
    }

    const synchronizeOverlay = () => {
      const trackingVisible = getEffectiveTrackingVisible(groupVisibility)
      syncTrackingOverlay(
        map,
        trackingVisible ? trackingSnapshot : EMPTY_TRACKING_SNAPSHOT,
        hiddenDeviceIds,
        hiddenBreadcrumbDeviceIds,
        trackingVisible && breadcrumbsVisible,
        trackingStyle,
        exactBreadcrumbDotState,
        attentionByDevice,
      )
      reportTrackingVisibleOnMap(trackingVisible)
    }

    const unregister = registerMapOverlaySync(map, 'tracking', 'tracking', synchronizeOverlay)
    return () => {
      unregister()
      clearTrackingVisibleOnMap()
    }
  }, [
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
    breadcrumbsVisible,
    groupVisibility,
    hiddenBreadcrumbDeviceIds,
    hiddenDeviceIds,
    trackingStyle,
    exactBreadcrumbDotState,
    trackingSnapshot,
    attentionByDevice,
    trackingMapUpdateFailed,
  ])

  useEffect(() => {
    const map = options.mapRef.current
    if (map === null) return
    const catalog = coverageCatalog
    const synchronizeOverlay = async (signal: AbortSignal) => {
      const manifest = latestCoverageManifest.current
      let activation: Awaited<ReturnType<typeof syncCoverageOverlay>> | null = null
      try {
        if (
          catalog !== null &&
          coverageController !== null &&
          !isCoverageOverlayAttached(map, catalog)
        ) {
          coverageController.notifyRendererDetached(catalog)
        }
        activation = await syncCoverageOverlay(map, catalog, {
          dayOmissions,
          dotsOnly: trackingStyle.breadcrumbTrailMode === 'dots',
          omittedDeviceIds: omittedCoverageDeviceIds.concat(JSON.parse(withheldTrails) as string[]),
          omittedPeriodKeys: omittedCoveragePeriodKeys,
        }, signal)
        await coverageController?.notifySelectionApplied(selectCoverageChunkKeys(manifest, {
          dayOmissions,
          omittedDeviceIds: omittedCoverageDeviceIds,
          omittedPeriodKeys: omittedCoveragePeriodKeys,
        }))
        if (catalog === null || coverageController === null) {
          activation.commit()
          activation.finalize()
        } else {
          await coverageController.notifyCatalogApplied(catalog, activation)
        }
      } catch (error) {
        activation?.rollback()
        if (error instanceof Error && error.name === 'AbortError') return
        const period = catalog?.periods[0]
        if (period !== undefined && catalog !== null) {
          coverageController?.notifyRendererFailure({
            missionId: catalog.missionId,
            periodKey: period.periodKey,
            revisionDigest: period.revisionDigest,
            ...(catalog.activationId === undefined
              ? {}
              : { activationId: catalog.activationId }),
            message: 'Coverage map source activation failed.',
          })
        }
        throw error
      }
    }
    return registerMapOverlaySync(map, 'coverage', 'coverage', synchronizeOverlay, {
      onStyleUnavailable: () => {
        coverageController?.notifyRendererDetached()
      },
    })
  }, [
    coverageCatalog,
    trackingStyle.breadcrumbTrailMode,
    coverageSelectionSignature,
    dayOmissions,
    withheldTrails,
    coverageController,
    omittedCoverageDeviceIds,
    omittedCoveragePeriodKeys,
    missionId,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])

  useEffect(() => {
    const map = options.mapRef.current

    if (map === null) {
      return
    }

    const synchronizeOverlay = (signal: AbortSignal) => {
      return syncMarkerOverlay(
        map,
        markerState,
        getEffectiveMarkerTypeVisibility(groupVisibility, markerTypeVisibility),
        hiddenMarkerIds,
        signal,
      )
    }

    return registerMapOverlaySync(map, 'markers', 'markers', synchronizeOverlay)
  }, [
    groupVisibility,
    hiddenMarkerIds,
    markerState,
    markerTypeVisibility,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])
}
