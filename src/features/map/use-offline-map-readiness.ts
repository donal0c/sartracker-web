import { useEffect, useState } from 'react'

import {
  getRenderableMapLabel,
  isOfficialMapId,
  type RenderableMapId,
} from '../../lib/map-config'
import type { OfficialMapSettings } from '../settings/settings-types'
import type { FieldReadinessChecklist } from './field-readiness-checklist'
import {
  describeOfflineMapReadiness,
  describeOfficialMapReadiness,
  type OfflineMapReadiness,
} from './offline-map-readiness'

type ServiceWorkerNavigator = Navigator & {
  readonly serviceWorker?: ServiceWorkerContainer
}

/**
 * Reads browser runtime support for viewed-tile offline map reuse.
 */
export function useOfflineMapReadiness(
  activeBasemapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
  checklist: FieldReadinessChecklist | null,
): OfflineMapReadiness {
  const [readiness, setReadiness] = useState(() =>
    readOfflineMapReadiness(activeBasemapId),
  )

  useEffect(() => {
    let cancelled = false

    function updateReadiness(): void {
      if (!cancelled) {
        setReadiness(readOfflineMapReadiness(activeBasemapId))
      }
    }

    updateReadiness()

    window.addEventListener('online', updateReadiness)
    window.addEventListener('offline', updateReadiness)

    const serviceWorker = (navigator as ServiceWorkerNavigator).serviceWorker
    serviceWorker?.addEventListener('controllerchange', updateReadiness)
    void serviceWorker?.ready.then(updateReadiness).catch(() => updateReadiness())

    return () => {
      cancelled = true
      window.removeEventListener('online', updateReadiness)
      window.removeEventListener('offline', updateReadiness)
      serviceWorker?.removeEventListener('controllerchange', updateReadiness)
    }
  }, [activeBasemapId])

  return isOfficialMapId(activeBasemapId) || officialMaps.status !== 'configured'
    ? describeOfficialMapReadiness({activeMapId: activeBasemapId, officialMaps, checklist})
    : readiness
}

/**
 * Converts browser service-worker/cache support into operator-facing map readiness.
 */
function readOfflineMapReadiness(
  activeBasemapId: RenderableMapId,
): OfflineMapReadiness {
  const serviceWorker = (navigator as ServiceWorkerNavigator).serviceWorker

  return describeOfflineMapReadiness({
    basemapLabel: getRenderableMapLabel(activeBasemapId),
    cacheStorageSupported: 'caches' in window,
    online: navigator.onLine,
    serviceWorkerReady: serviceWorker?.controller !== null && serviceWorker?.controller !== undefined,
    serviceWorkerSupported: serviceWorker !== undefined,
  })
}
