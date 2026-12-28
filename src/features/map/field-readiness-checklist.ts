import { getRenderableMapLabel, isOfficialMapId, type RenderableMapId } from '../../lib/map-config'
import type { OfficialMapPackageSettings, OfficialMapSettings } from '../settings/settings-types'
import { officialMapViewKey, type OfficialMapViewQualification } from './official-map-view-qualification'
import { createUncheckedOfflineMapCoverage, type OfflineMapCoverage } from './offline-map-coverage'

export type FieldReadinessVerdict = 'ready' | 'not_ready'

export type FieldReadinessTone = 'success' | 'danger' | 'warning'

export type FieldReadinessCheckItem = {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly detail: string
}

export type FieldReadinessChecklist = {
  readonly currentResult: boolean
  readonly verdict: FieldReadinessVerdict
  readonly tone: FieldReadinessTone
  readonly summaryLabel: string
  readonly summaryDetail: string
  readonly items: readonly FieldReadinessCheckItem[]
  readonly lastVerifiedAt: string | null
}

export type FieldReadinessInput = {
  readonly activeMapId: RenderableMapId
  readonly officialMaps: OfficialMapSettings
  readonly viewBounds: { readonly west: number; readonly south: number; readonly east: number; readonly north: number } | null
  readonly viewZoom?: number | undefined
  readonly viewUnavailableReason?: string | undefined
  readonly qualification?: OfficialMapViewQualification | null | undefined
  readonly coverage?: OfflineMapCoverage
}

/**
 * Produces a consolidated field-readiness checklist for the active map configuration.
 * Returns a structured verdict with individual check items an operator can audit.
 */
export function buildFieldReadinessChecklist(input: FieldReadinessInput): FieldReadinessChecklist {
  const items: FieldReadinessCheckItem[] = []
  const mapLabel = getRenderableMapLabel(input.activeMapId)

  const packageCheck = checkPackageReady(input.activeMapId, input.officialMaps)
  items.push(packageCheck)

  const current = currentViewResult(input)
  const coverageCheck = checkViewCoverage({...input, qualification: current})
  items.push(coverageCheck)

  const fallbackCheck = checkSourceFallback(input.activeMapId, input.officialMaps)
  items.push(fallbackCheck)

  const verifiedCheck = checkLastVerified(input.activeMapId, input.officialMaps)
  items.push(verifiedCheck)

  const allPassed = items.every((item) => item.passed)
  const summary = describeView()
  return {
    verdict: allPassed ? 'ready' : 'not_ready',
    currentResult: current !== null,
    ...summary,
    items,
    lastVerifiedAt: getLastVerifiedAt(input.activeMapId, input.officialMaps),
  }

  /** Count only verified tiles. A full overview can still lack verified detail. */
  function describeView(): Pick<FieldReadinessChecklist, 'tone' | 'summaryLabel' | 'summaryDetail'> {
    if (!packageCheck.passed) return {tone: 'danger', summaryLabel: 'Not field ready', summaryDetail: packageCheck.detail}
    if (allPassed) return {tone: 'success', summaryLabel: 'Field ready',
      summaryDetail: `${mapLabel}: this view only, at tile z${current?.sourceZoom ?? input.viewZoom}. Recheck after moving or zooming.`}
    if (input.coverage?.status === 'checking') return {tone: 'warning', summaryLabel: 'Checking current view',
      summaryDetail: 'Wait for the result before relying on this map.'}
    if (input.coverage?.status === 'unavailable' || current?.status === 'error') {
      return {tone: 'danger', summaryLabel: 'Coverage check failed', summaryDetail: 'Use another map until the check succeeds.'}
    }
    if (!current) return {tone: 'warning', summaryLabel: 'Current view not checked',
      summaryDetail: 'Use Maps → Check View at the zoom you need.'}
    if (current.status !== 'complete') {
      return current.usableTiles === 0
        ? {tone: 'danger', summaryLabel: 'No offline detail verified', summaryDetail: 'Do not rely on this view. Use another map.'}
        : {tone: 'warning', summaryLabel: 'Partial or uncertain coverage', summaryDetail: 'Do not rely on this view alone. Zoom in and check again.'}
    }
    return {tone: 'danger', summaryLabel: 'Not field ready', summaryDetail: 'Review the failed checks before relying on this map.'}
  }
}

/** Keep the Check View line consistent with the verdict for this exact view. */
export function describeFieldCoverage(checklist: FieldReadinessChecklist, coverage: OfflineMapCoverage): OfflineMapCoverage {
  const stale = !checklist.currentResult && ['complete', 'missing', 'partial', 'error'].includes(coverage.status)
  if (stale) return createUncheckedOfflineMapCoverage()
  if (coverage.status !== 'complete' || checklist.verdict === 'ready') return coverage
  return {
    ...coverage,
    status: 'unavailable',
    tone: 'danger',
    label: 'View checked · Not field ready',
    detail: checklist.items.filter(item => !item.passed).map(item => item.detail).join(' '),
  }
}

function checkPackageReady(
  activeMapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
): FieldReadinessCheckItem {
  if (!isOfficialMapId(activeMapId)) {
    return {
      id: 'package_ready',
      label: 'Official package registered',
      passed: false,
      detail: 'Active map is a public fallback. Switch to an official map for field readiness.',
    }
  }

  const readyPackage = findReadyPackage(activeMapId, officialMaps)
  if (readyPackage !== undefined) {
    return {
      id: 'package_ready',
      label: 'Official package registered',
      passed: true,
      detail: 'Offline map installed.',
    }
  }

  const anyPackage = officialMaps.packages.find((p) => p.mapId === activeMapId)
  if (anyPackage !== undefined) {
    const statusLabel = anyPackage.status === 'missing' ? 'missing' : anyPackage.status === 'invalid' ? 'unreadable' : 'pending'
    return {
      id: 'package_ready',
      label: 'Official package registered',
      passed: false,
      detail: `Package is registered but ${statusLabel}. Reconnect or replace the local package.`,
    }
  }

  return {
    id: 'package_ready',
    label: 'Official package registered',
    passed: false,
    detail: 'No official offline package is registered for this map.',
  }
}

/** Apply the same view and package checks to positive and negative results. */
function currentViewResult(input: FieldReadinessInput): OfficialMapViewQualification | null {
  const {activeMapId, officialMaps, viewBounds, viewZoom, qualification} = input
  if (!qualification || !viewBounds || viewZoom === undefined || !isOfficialMapId(activeMapId) ||
      officialMapViewKey(qualification) !== officialMapViewKey({mapId: activeMapId, bounds: viewBounds, zoom: viewZoom})) return null
  // Match the native checker: Discovery also examines other levels for finer detail.
  const ready = officialMaps.packages.filter(pack => pack.mapId === activeMapId && pack.status === 'ready' &&
    (activeMapId === 'official_discovery_topo' || (pack.minZoom !== null && pack.maxZoom !== null &&
      viewZoom >= pack.minZoom && viewZoom <= pack.maxZoom && pack.attestation?.version === 1)))
  const identities = qualification.packageIdentities
  if (!ready.length && qualification.status !== 'missing') return null
  const current = identities.length === ready.length && ready.every((pack, index) =>
    pack.id === identities[index]?.id && pack.attestation !== undefined && pack.attestation.sha256 === identities[index]?.sha256)
  return current ? qualification : null
}

function checkViewCoverage(input: FieldReadinessInput): FieldReadinessCheckItem {
  const {activeMapId, officialMaps, viewBounds, qualification} = input
  if (viewBounds === null) {
    return {
      id: 'view_covered',
      label: 'Current view covered',
      passed: false,
      detail: input.viewUnavailableReason ?? 'Map view is not available. Open the map and check coverage.',
    }
  }

  const ready = officialMaps.packages.filter(pack => pack.mapId === activeMapId && pack.status === 'ready')
  const bounds = ready.flatMap(pack => pack.bounds ? [pack.bounds] : [])
  if (!bounds.length || bounds.length !== ready.length) {
    return {
      id: 'view_covered',
      label: 'Current view covered',
      passed: false,
      detail: 'No ready package with known bounds to check against.',
    }
  }

  // The combined envelope is a rejection hint only. The native pixel check must prove every seam.
  const boundsCovered =
    viewBounds.west >= Math.min(...bounds.map(box => box[0])) &&
    viewBounds.east <= Math.max(...bounds.map(box => box[2])) &&
    viewBounds.south >= Math.min(...bounds.map(box => box[1])) &&
    viewBounds.north <= Math.max(...bounds.map(box => box[3]))
  const covered = boundsCovered &&
    qualification?.status === 'complete' && qualification.totalTiles > 0 &&
    qualification.usableTiles === qualification.totalTiles

  return {
    id: 'view_covered',
    label: 'Current view covered',
    passed: covered,
    detail: qualification && (covered || qualification.status !== 'complete')
      ? qualification.message
      : !boundsCovered ? 'The visible area extends beyond the offline package. Pan to the mission area or use a broader package.' :
        'Use Check View to verify actual local tiles for the current area and zoom. Saved bounds alone do not prove coverage.',
  }
}

function checkSourceFallback(
  activeMapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
): FieldReadinessCheckItem {
  const hasReadyPackage = findReadyPackage(activeMapId, officialMaps) !== undefined
  const hasOnlineSource =
    officialMaps.status === 'configured' &&
    officialMaps.availableSources.includes(activeMapId as OfficialMapPackageSettings['mapId'])

  if (hasReadyPackage && hasOnlineSource) {
    return {
      id: 'source_fallback',
      label: 'Fallback source available',
      passed: true,
      detail: 'Online MapGenie source is configured as fallback if the local package does not cover an area.',
    }
  }

  if (hasReadyPackage && !hasOnlineSource) {
    return {
      id: 'source_fallback',
      label: 'Online fallback optional',
      passed: true,
      detail: 'Online fallback is not configured. It is not required for verified offline areas.',
    }
  }

  if (!hasReadyPackage && hasOnlineSource) {
    return {
      id: 'source_fallback',
      label: 'Fallback source available',
      passed: false,
      detail: 'Online source is configured but no offline package is ready. Network-dependent maps are not field-safe.',
    }
  }

  return {
    id: 'source_fallback',
    label: 'Fallback source available',
    passed: false,
    detail: 'No offline package or online source is available. Import a package or configure the MapGenie source.',
  }
}

function checkLastVerified(
  activeMapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
): FieldReadinessCheckItem {
  const readyPackage = findReadyPackage(activeMapId, officialMaps)
  if (readyPackage === undefined) {
    return {
      id: 'last_verified',
      label: 'Recently verified',
      passed: false,
      detail: 'No ready package to verify.',
    }
  }

  if (readyPackage.verifiedAt === '') {
    return {
      id: 'last_verified',
      label: 'Recently verified',
      passed: false,
      detail: 'Package has not been verified. Save Settings to re-validate.',
    }
  }

  return {
    id: 'last_verified',
    label: 'Package verified',
    passed: true,
    detail: `Last verified: ${formatVerifiedTimestamp(readyPackage.verifiedAt)}.`,
  }
}

function findReadyPackage(
  activeMapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
): OfficialMapPackageSettings | undefined {
  return officialMaps.packages.find(
    (p) => p.mapId === activeMapId && p.status === 'ready',
  )
}

function getLastVerifiedAt(
  activeMapId: RenderableMapId,
  officialMaps: OfficialMapSettings,
): string | null {
  const readyPackage = findReadyPackage(activeMapId, officialMaps)
  if (readyPackage === undefined || readyPackage.verifiedAt === '') return null
  return readyPackage.verifiedAt
}

function formatVerifiedTimestamp(timestamp: string): string {
  try {
    const date = new Date(timestamp)
    if (Number.isNaN(date.getTime())) return 'Unknown'
    return date.toLocaleString('en-IE', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return 'Unknown'
  }
}
