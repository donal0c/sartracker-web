import { useEffect, useRef, useState } from 'react'
import { useMissionStore } from '../../features/mission/mission-store'
import type { DiscoveryPreview, OfficialMapImportProgress } from '../../types/electron-bridge'
import { DiscoveryReview } from './discovery-preview'

import type { AppSettingsDraft, CoordinateDisplayMode } from '../../features/settings/settings-types'
import type { SettingsValidationContext } from '../../features/settings/settings-validation'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'
import { OfficialMapPackageStatus } from './official-map-settings'
import { What3wordsSettings } from './what3words-settings'
import {
  addPendingOfficialMapPackage,
  formatOfficialMapStatus,
} from '../../features/settings/official-map-package-draft'
import {
  ChoiceButton,
  SettingsGroup,
  TextField,
} from './settings-fields'
import {
  updateDraft,
  type SettingsDraftSetter,
} from '../../features/settings/settings-draft-edit'

type MappingSectionProps = {
  readonly busy: boolean
  /** True while map changes need the passphrase. Checks and viewing stay open. */
  readonly locked: boolean
  /** Checks the lock again after the desktop app refused a change. */
  readonly onRefused: () => void
  readonly beginImport: () => AbortSignal | null
  readonly onProgress: (progress: OfficialMapImportProgress | null) => void
  readonly draft: AppSettingsDraft
  readonly setDraft: SettingsDraftSetter
  readonly validationContext: SettingsValidationContext | undefined
  readonly coordinateDisplayMode: CoordinateDisplayMode
  readonly onCoordinateDisplayModeChange: (mode: CoordinateDisplayMode) => void
  /** Reports a failure the operator must see, or clears it with null. */
  readonly onError: (message: string | null) => void
}

/**
 * Mapping: the official map source and offline packages, and how coordinates
 * are shown on screen.
 */
export function MappingSection(props: MappingSectionProps) {
  const { draft, setDraft, validationContext, onError } = props
  const [choosingSource, setChoosingSource] = useState(false)
  const [review, setReview] = useState<{ file: string; preview: DiscoveryPreview } | null>(null)
  const pending = draft.officialMaps.packages.find((entry) => entry.status === 'pending')
  const phase = useMissionStore(state => state.phase)
  const blocked = phase !== 'idle'
  useEffect(() => {
    if (blocked) setReview(null)
  }, [blocked])
  const [mapError, setMapError] = useState<string | null>(null)
  const notice = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (mapError) notice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [mapError])

  return (
    <>
      <SettingsGroup
        title="Official maps"
        description="Choose the single Discovery GeoTIFF (.tif or .tiff) or a prepared .mbtiles file. MapGenie is optional and needs an internet connection."
      >
        <div
          className="border border-[var(--sar-line)] bg-[var(--sar-panel-sunken)] px-4 py-3 text-sm text-stone-200"
          data-testid="official-map-source-status"
        >
          <p className="sar-section-label">Online MapGenie service</p>
          <p className="font-semibold text-stone-100">
            {draft.officialMaps.status === 'not_configured' ? 'Online MapGenie is not configured.' : draft.officialMaps.message}
          </p>
          <dl className="mt-2 grid gap-2 text-xs text-stone-300 md:grid-cols-3">
            <div>
              <dt className="sar-section-label">Status</dt>
              <dd>{formatOfficialMapStatus(draft.officialMaps.status)}</dd>
            </div>
            <div>
              <dt className="sar-section-label">Username</dt>
              <dd>{draft.officialMaps.username || 'Not configured'}</dd>
            </div>
            <div>
              <dt className="sar-section-label">Services</dt>
              <dd>{draft.officialMaps.serviceCount}</dd>
            </div>
          </dl>
        </div>

        {validationContext?.hostedBrowserMode === true ? (
          <div
            className="sar-inline-alert px-4 py-3 text-sm leading-relaxed"
            data-testid="hosted-official-map-guidance"
          >
            Hosted browser testing does not load private MapGenie credentials or licensed map files. Official maps stay not configured here unless a controlled hosted test source is added later.
          </div>
        ) : null}

        <fieldset className="space-y-4" disabled={props.locked}>
          <div className="space-y-2">
            <p className="sar-section-label">Online source (optional)</p>
            <div className="flex gap-3">
              <ChoiceButton
                active={draft.officialMaps.sourceType === 'none'}
                label="None"
                onClick={() =>
                  updateDraft(setDraft, (current) => ({
                    ...current,
                    officialMaps: { ...current.officialMaps, sourceType: 'none', sourcePath: '' },
                  }))
                }
              />
              <ChoiceButton
                active={draft.officialMaps.sourceType === 'mapgenie_file'}
                label="MapGenie file"
                onClick={() =>
                  updateDraft(setDraft, (current) => ({
                    ...current,
                    officialMaps: { ...current.officialMaps, sourceType: 'mapgenie_file' },
                  }))
                }
              />
            </div>
          </div>

          <TextField
            label="MapGenie source file"
            testId="official-map-source-path"
            value={draft.officialMaps.sourcePath}
            error={undefined}
            onChange={(value) =>
              updateDraft(setDraft, (current) => ({
                ...current,
                officialMaps: {
                  ...current.officialMaps,
                  sourceType: value.trim() === '' ? current.officialMaps.sourceType : 'mapgenie_file',
                  sourcePath: value,
                },
              }))
            }
          />

          {isElectronRuntimeAvailable() ? (
            <div className="grid gap-3 md:grid-cols-2">
              <button
                className="sar-button px-4 py-3 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
                data-testid="choose-official-map-source-file"
                disabled={choosingSource}
                onClick={() => {
                  void handleChooseSourceFile()
                }}
                type="button"
              >
                {choosingSource ? 'Choosing…' : 'Choose MapGenie File'}
              </button>
              <button
                className="sar-button px-4 py-3 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
                data-testid="choose-official-map-package"
                aria-describedby={blocked || mapError ? 'map-setup-notice' : undefined}
                disabled={blocked || props.busy || pending !== undefined}
                onClick={() => {
                  void handleChoosePackage()
                }}
                type="button"
              >
                Add Discovery map
              </button>
            </div>
          ) : null}
        </fieldset>

        {isElectronRuntimeAvailable() && (blocked || mapError) && (
          <div id="map-setup-notice" ref={notice} role={blocked ? 'status' : 'alert'}
            className="border-l-4 border-amber-600 bg-amber-50 px-4 py-3 text-sm text-amber-950">
            <strong className="block">{!blocked ? 'Map installation stopped' :
              phase === 'active' ? 'A mission is running' :
              phase === 'paused' ? 'A mission is paused' : 'Mission recovery is pending'}</strong>
            {phase === 'recovery' ? 'Resolve mission recovery first. Install Discovery maps between missions.' :
              blocked ? 'Install Discovery maps between missions. Wait until the mission is finished. Pausing it won’t enable installation.' : mapError}
          </div>
        )}
        {review && !blocked && !props.busy && !props.locked && (
          <DiscoveryReview preview={review.preview}
            dismiss={() => setReview(null)} prepare={() => void handleChoosePackage(review)} />
        )}
        <fieldset disabled={props.busy}>
          <OfficialMapPackageStatus
            draft={draft}
            locked={props.locked}
            onRemove={async (packageId) => {
              if (pending?.id === packageId) {
                try {
                  await window.sartrackerElectron?.discardOfficialMapPackageImport?.(pending.packagePath)
                } catch {
                  onError('Could not clear the pending map. Restart and check Settings.')
                  return
                }
              }
              updateDraft(setDraft, (current) => ({
                ...current,
                officialMaps: {
                  ...current.officialMaps,
                  packages: current.officialMaps.packages.filter((mapPackage) => mapPackage.id !== packageId),
                },
              }))
            }}
          />
        </fieldset>
      </SettingsGroup>

      <SettingsGroup
        title="Coordinate display"
        description="Which coordinate format is shown first. Display only: stored positions do not change."
        testId="settings-coordinate-display-mode"
      >
        <div className="flex gap-3">
          <ChoiceButton
            active={props.coordinateDisplayMode === 'wgs84_first'}
            label="Lat/Lon first"
            testId="settings-coordinate-display-wgs84"
            onClick={() => props.onCoordinateDisplayModeChange('wgs84_first')}
          />
          <ChoiceButton
            active={props.coordinateDisplayMode === 'tm65_first'}
            label="TM65 first"
            testId="settings-coordinate-display-tm65"
            onClick={() => props.onCoordinateDisplayModeChange('tm65_first')}
          />
        </div>
      </SettingsGroup>
      <What3wordsSettings locked={props.locked} onRefused={props.onRefused} />
    </>
  )

  /** Lets the operator pick a MapGenie source file through the desktop chooser. */
  async function handleChooseSourceFile(): Promise<void> {
    setChoosingSource(true)
    onError(null)
    try {
      const chooser = window.sartrackerElectron?.chooseOfficialMapSourceFilePath
      if (chooser === undefined) {
        throw new Error('Official map source file chooser is only available in the Electron app.')
      }
      const sourcePath = await chooser()
      if (sourcePath !== null) {
        updateDraft(setDraft, (current) => ({
          ...current,
          officialMaps: { ...current.officialMaps, sourceType: 'mapgenie_file', sourcePath },
        }))
      }
    } catch (chooseError) {
      onError(toErrorMessage(chooseError))
    } finally {
      setChoosingSource(false)
    }
  }

  /** Imports an offline discovery package chosen through the desktop chooser. */
  async function handleChoosePackage(confirmed?: NonNullable<typeof review>): Promise<void> {
    let unsubscribe: (() => void) | undefined
    const signal = props.beginImport()
    if (!signal) return
    setMapError(null)
    onError(null)
    try {
      const chooser = window.sartrackerElectron?.chooseOfficialMapPackagePath
      if (chooser === undefined) {
        throw new Error('Official map package chooser is only available in the Electron app.')
      }
      const importer = window.sartrackerElectron?.importOfficialMapPackage
      if (importer === undefined) {
        throw new Error('Official map package import is only available in the Electron app.')
      }
      setReview(null)
      const packagePath = confirmed?.file ?? await chooser()
      if (useMissionStore.getState().phase !== 'idle') return
      if (packagePath !== null && !signal.aborted) {
        if (/\.tiff?$/iu.test(packagePath) && !confirmed) {
          props.onProgress({ phase: 'preview', completed: 0, total: null })
          const preview = await window.sartrackerElectron?.previewDiscoveryGeoTiff?.(packagePath)
          if (!preview) throw new Error('Discovery GeoTIFF setup is unavailable. Use a prepared map package.')
          if (!signal.aborted && useMissionStore.getState().phase === 'idle') setReview({ file: packagePath, preview })
          return
        }
        props.onProgress({ phase: confirmed ? 'source' : 'copy', completed: 0, total: null })
        unsubscribe = window.sartrackerElectron?.onOfficialMapPackageProgress?.((progress) => {
          if (!signal.aborted) props.onProgress(progress)
        })
        if (unsubscribe) signal.addEventListener('abort', unsubscribe, { once: true })
        const imported = await importer({ sourcePath: packagePath, mapId: 'official_discovery_topo',
          ...(confirmed ? { ticket: confirmed.preview.ticket } : {}) })
        if (signal.aborted) {
          // A check may finish just before the cancellation reaches Electron.
          await window.sartrackerElectron?.discardOfficialMapPackageImport?.(imported.packagePath)
          return
        }
        updateDraft(setDraft, (current) => ({
          ...current,
          officialMaps: {
            ...current.officialMaps,
            packages: addPendingOfficialMapPackage({
              packages: current.officialMaps.packages,
              packagePath: imported.packagePath,
              message: imported.message,
              sizeBytes: imported.sizeBytes,
              details: imported.details,
            }),
          },
        }))
      }
    } catch (chooseError) {
      if (signal.aborted) return
      props.onRefused()
      const message = toErrorMessage(chooseError).replace(/^Error invoking remote method '[^']+': Error: /u, '')
      setMapError(message.includes('outside an active mission')
        ? 'Install maps between missions. Check for a running or paused mission and any pending recovery.'
        : message)
    } finally {
      if (!signal.aborted) {
        unsubscribe?.()
        props.onProgress(null)
      }
    }
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.'
}
