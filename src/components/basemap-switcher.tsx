import {
  MAP_CATALOGUE_GROUPS,
  getRenderableMapLabel,
  isOfficialMapId,
  type MapCatalogueGroup,
  type RenderableMapId,
} from '../lib/map-config'
import type { MapHealth } from '../lib/map-health'
import { IrishGridToggle } from './irish-grid-toggle'
import { closeMapMenu, toggleMapMenu, useMapMenuStore } from '../features/map/map-menu-store'
import type { FieldReadinessChecklist } from '../features/map/field-readiness-checklist'
import type { OfflineMapCoverage } from '../features/map/offline-map-coverage'
import type { OfflineMapReadiness } from '../features/map/offline-map-readiness'

type BasemapSwitcherProps = {
  readonly activeBasemapId: RenderableMapId
  readonly catalogueGroups?: readonly MapCatalogueGroup[]
  readonly coverage?: OfflineMapCoverage
  readonly fieldReadiness?: FieldReadinessChecklist | undefined
  readonly mapHealth?: MapHealth
  readonly offlineReadiness?: OfflineMapReadiness
  readonly onBasemapChange: (basemapId: RenderableMapId) => void
  readonly onCheckCoverage?: () => void
}

/**
 * Renders compact map style selection without keeping every basemap button on the map.
 */
export function BasemapSwitcher({
  activeBasemapId,
  catalogueGroups = MAP_CATALOGUE_GROUPS,
  coverage,
  fieldReadiness,
  mapHealth,
  offlineReadiness,
  onBasemapChange,
  onCheckCoverage,
}: BasemapSwitcherProps) {
  // One menu open at a time: opening Maps closes Map Tools (DON-381).
  const menuOpen = useMapMenuStore((state) => state.open === 'maps')
  const checkingCoverage = coverage?.status === 'checking'
  const singleVerdict = coverage?.status === 'unchecked' && fieldReadiness?.tone === 'warning'
    && fieldReadiness.summaryLabel === coverage.label && offlineReadiness?.label.endsWith(coverage.label)

  function handleBasemapSelection(basemapId: RenderableMapId): void {
    onBasemapChange(basemapId)
    closeMapMenu('maps')
  }

  return (
    <div
      className="sar-control-dock absolute left-4 top-4 z-30 rounded px-2 py-2"
      data-testid="basemap-switcher"
    >
      <button
        aria-expanded={menuOpen}
        className="flex items-center gap-2 px-2 py-1.5 text-left"
        data-testid="basemap-menu-toggle"
        onClick={() => toggleMapMenu('maps')}
        type="button"
      >
        <span className="text-[12px] font-black uppercase tracking-[0.2em] text-amber-200">
          Maps
        </span>
        <span className="border border-stone-500 bg-[var(--sar-panel-raised)] px-2 py-1 text-[12px] font-bold text-stone-50">
          {getRenderableMapLabel(activeBasemapId)}
        </span>
        <span aria-hidden="true" className="text-stone-200" data-menu-chevron="">
          {menuOpen ? '^' : 'v'}
        </span>
      </button>

      {menuOpen ? (
        <div className="mt-2 grid min-w-56 gap-2 border-t border-[var(--sar-line)] pt-2">
          {activeBasemapId === 'official_discovery_topo' && <IrishGridToggle />}
          {catalogueGroups.map((group) => (
            <section data-testid={`map-catalogue-group-${group.id}`} key={group.id}>
              <h3 className="mb-1 px-1 text-[12px] font-black uppercase tracking-[0.14em] text-stone-300">
                {group.label}
              </h3>
              <div className="grid gap-1.5">
                {group.items.map((item) => {
                  const mapId = item.mapId
                  const isActive = mapId === activeBasemapId
                  const isAvailable = item.availability === 'available' && mapId !== undefined

                  return (
                    <button
                      className={`border px-2.5 py-1.5 text-left text-[11px] font-bold transition ${
                        isActive
                          ? 'border-amber-300 bg-amber-300 text-stone-950 shadow-inner'
                          : isAvailable
                            ? 'border-stone-500 bg-stone-950/65 text-stone-100 hover:border-amber-300 hover:bg-stone-900/85'
                            : 'cursor-not-allowed border-stone-700 bg-stone-950/35 text-stone-400'
                      }`}
                      data-testid={`basemap-btn-${item.id}`}
                      disabled={!isAvailable}
                      key={item.id}
                      onClick={() => {
                        if (mapId !== undefined) {
                          handleBasemapSelection(mapId)
                        }
                      }}
                      title={item.description}
                      type="button"
                    >
                      <span>{item.label}</span>
                      {!isAvailable ? (
                        <span className="ml-2 text-[9px] font-black uppercase tracking-[0.12em] text-stone-500">
                          Not configured
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </section>
          ))}
          <div
            className="mt-1 space-y-2 border-t border-[var(--sar-line)] pt-2 text-[11px]"
            data-testid="basemap-status-section"
          >
            {mapHealth !== undefined ? (
              <div className="flex items-center gap-2" data-testid="basemap-map-health">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    mapHealth.status === 'ready'
                      ? (isOfficialMapId(activeBasemapId) ? 'bg-stone-400' : 'bg-emerald-400')
                      : mapHealth.status === 'loading'
                        ? 'bg-amber-400 animate-pulse'
                        : 'bg-rose-400'
                  }`}
                />
                <span className="text-stone-200">{mapHealth.message}</span>
              </div>
            ) : null}
            {offlineReadiness !== undefined && !singleVerdict ? (
              <div className="flex items-center gap-2" data-testid="basemap-offline-readiness">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    offlineReadiness.tone === 'success'
                      ? 'bg-emerald-400'
                      : offlineReadiness.tone === 'warning'
                        ? 'bg-amber-400'
                        : offlineReadiness.tone === 'danger'
                          ? 'bg-rose-400'
                          : 'bg-stone-400'
                  }`}
                />
                <span className="text-stone-200">{offlineReadiness.label}</span>
              </div>
            ) : null}
            <p className="text-[10px] font-semibold text-stone-300" data-testid="basemap-grid-note">
              Offline Discovery includes a 1 km Irish Grid when zoomed in. Printed online lines cannot be switched off.
            </p>
            {coverage !== undefined && onCheckCoverage !== undefined ? (
              <div data-testid="basemap-offline-coverage">
                <div className="grid gap-1">
                  {singleVerdict ? (
                    <span className="font-semibold text-stone-100" data-testid="basemap-offline-readiness">
                      Offline map installed · <span data-testid="field-readiness-verdict">{coverage.label}</span>
                    </span>
                  ) : <span className="font-semibold text-stone-100">{coverage.label}</span>}
                  <button
                    className="whitespace-nowrap border border-stone-400 px-2 py-1 text-[10px] font-black uppercase tracking-[0.14em] text-stone-100 transition hover:border-amber-300 hover:bg-white/10 disabled:cursor-wait disabled:opacity-60"
                    data-testid="check-offline-map-coverage"
                    disabled={checkingCoverage}
                    onClick={onCheckCoverage}
                    type="button"
                  >
                    {checkingCoverage ? 'Checking' : 'Check View'}
                  </button>
                </div>
                <p className="mt-1 text-[10px] text-stone-300">{coverage.detail}</p>
              </div>
            ) : null}
            {fieldReadiness !== undefined ? (
              <FieldReadinessPanel fieldReadiness={fieldReadiness} showVerdict={!singleVerdict} />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

const FIELD_READINESS_TONE_CLASSES: Record<string, string> = {
  success: 'border-emerald-400/60 bg-emerald-950/50',
  warning: 'border-amber-400/60 bg-amber-950/50',
  danger: 'border-rose-400/60 bg-rose-950/50',
}

function FieldReadinessPanel({
  fieldReadiness,
  showVerdict,
}: {
  readonly fieldReadiness: FieldReadinessChecklist
  readonly showVerdict: boolean
}) {
  return (
    <div
      className={`mt-1 border px-2.5 py-2 ${FIELD_READINESS_TONE_CLASSES[fieldReadiness.tone] ?? ''}`}
      data-testid="field-readiness-checklist"
    >
      {showVerdict && <>
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              fieldReadiness.tone === 'success'
                ? 'bg-emerald-400'
                : fieldReadiness.tone === 'warning'
                  ? 'bg-amber-400'
                  : 'bg-rose-400'
            }`}
          />
          <span
            className="text-[11px] font-bold text-stone-50"
            data-testid="field-readiness-verdict"
          >
            {fieldReadiness.summaryLabel}
          </span>
        </div>
        <p className="mt-1 text-[10px] text-stone-300">{fieldReadiness.summaryDetail}</p>
      </>}
      <details>
        <summary className="cursor-pointer py-1 font-semibold">Offline check details</summary>
        <ul className="mt-2 grid gap-1">
          {fieldReadiness.items.map((item) => (
            <li
              className="flex items-start gap-1.5 text-[10px]"
              data-testid={`field-readiness-item-${item.id}`}
              key={item.id}
            >
              <span className={`mt-0.5 shrink-0 ${item.passed ? 'text-emerald-400' : 'text-rose-400'}`}>
                {item.passed ? '✓' : '✗'}
              </span>
              <span className="text-stone-200">
                <span className="font-semibold">{item.label}</span>
                <span className="ml-1 text-stone-400">{item.detail}</span>
              </span>
            </li>
          ))}
        </ul>
        {fieldReadiness.lastVerifiedAt !== null ? (
          <p className="mt-1.5 text-[9px] text-stone-400" data-testid="field-readiness-last-verified">
            Package verified: {new Date(fieldReadiness.lastVerifiedAt).toLocaleString('en-IE', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </p>
        ) : null}
      </details>
    </div>
  )
}
