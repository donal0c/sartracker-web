import { useState } from 'react'

import { useDrawingStore } from '../features/drawings/drawing-store'
import type { DrawingRuntimeController } from '../features/drawings/start-drawing-runtime'
import {
  formatBearingDegrees,
  formatDistance,
  geodesicBearing,
  geodesicDistance,
  geodesicPolygonArea,
} from '../features/drawings/drawing-math'
import {
  describeDeclination,
  getDrawingBearingNotice,
  readLineMetadata,
  readRecordedDeclination,
  resolveDrawingBearings,
} from '../features/drawings/drawing-bearings'
import { bearingLineHasSameInputs, getBearingLineSaveError } from '../features/drawings/drawing-builders'
import { isDrawingDraftSaveable } from '../features/drawings/drawing-draft-factories'
import { LPB_CATEGORIES, LPB_PERCENTILE_ORDER, LPB_RING_COLORS } from '../features/drawings/lpb-data'
import {
  MAX_MANUAL_RANGE_RING_COUNT,
  SEARCH_AREA_STATUSES,
  type DrawingDraft,
  type DrawingDialogState,
} from '../features/drawings/drawing-types'
import { ColorPaletteInput } from './color-palette-input'
import { DialogOverlay } from './dialog-overlay'
import { formatIrishGridReference, isWithinIreland, wgs84ToTM65 } from '../lib/coordinates'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT, SAVED_NOTES_LIMIT } from '../lib/saved-text-limit'
import type { Drawing } from '../infrastructure/mission-store/tauri-mission-store'

const DRAWING_DIALOG_TITLE_ID = 'drawing-dialog-title'

type DrawingDraftUpdate<TDraft extends DrawingDraft = DrawingDraft> =
  | TDraft
  | ((current: DrawingDraft) => TDraft)

/**
 * Renders the modal drawing form used for create/edit flows.
 */
export function DrawingDialog() {
  const controller = useDrawingStore((state) => state.controller)
  const dialog = useDrawingStore((state) => state.dialog)
  if (dialog === null || controller === null) return null

  return (
    <DrawingDialogBody
      controller={controller}
      dialog={dialog}
      key={`${dialog.mode}:${dialog.draft.id ?? dialog.draft.type}`}
    />
  )
}

/** Resets local retire confirmation when the drawing changes or the dialog closes. */
function DrawingDialogBody({ dialog, controller }: {
  readonly dialog: DrawingDialogState
  readonly controller: DrawingRuntimeController
}) {
  const saving = useDrawingStore((state) => state.saving)
  const runtimeError = useDrawingStore((state) => state.error)
  const [deleteConfirmationVisible, setDeleteConfirmationVisible] = useState(false)

  /** Clears the confirmation for every operator dismissal path. */
  const closeDialog = (): void => {
    setDeleteConfirmationVisible(false)
    controller.closeDialog()
  }

  const draft = dialog.draft
  const bearingSaveError = draft.type === 'bearing_line' ? getBearingLineSaveError(draft, dialog.original) : null

  return (
    <DialogOverlay
      labelledBy={DRAWING_DIALOG_TITLE_ID}
      onClose={closeDialog}
      open={dialog !== null}
      panelClassName="max-h-[calc(100vh-4rem)] w-full max-w-3xl overflow-y-auto rounded-3xl border border-stone-700 bg-stone-900 p-6 shadow-2xl shadow-black/40"
      testId="drawing-dialog"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-[0.3em] text-amber-300">
            {dialog.mode === 'create' ? 'New Drawing' : 'Edit Drawing'}
          </p>
          <h2 className="mt-2 text-xl font-semibold text-stone-50" id={DRAWING_DIALOG_TITLE_ID}>
            {DRAWING_DIALOG_TITLES[draft.type]}
          </h2>
        </div>
        <button
          className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-2 text-sm text-stone-200"
          onClick={closeDialog}
          type="button"
        >
          Close
        </button>
      </div>

      <div className="mt-6 space-y-6">
        {/* While this drawing is being saved its fields hold still: what closes is what was saved [DON-406]. */}
        <fieldset className="m-0 min-w-0 space-y-6 border-0 p-0" data-testid="drawing-dialog-fields" disabled={saving}>
        {draft.type === 'text_label' ? (
          <TextLabelSection
            draft={draft}
            onChange={(nextDraft) => controller.updateDraft(nextDraft)}
          />
        ) : (
          <section className="grid gap-4 md:grid-cols-2">
            <Field
              label="Name"
              savedLimit={SAVED_NAME_LIMIT}
              onChange={(value) =>
                controller.updateDraft((current) =>
                  current.type === 'text_label' ? current : { ...current, name: value },
                )
              }
              required={draft.name.trim() === ''}
              requiredTestId="drawing-name-required"
              testId="drawing-name-input"
              value={draft.name}
            />
            <Field
              label="Description"
              savedLimit={SAVED_NOTES_LIMIT}
              onChange={(value) =>
                controller.updateDraft((current) =>
                  current.type === 'text_label'
                    ? current
                    : { ...current, description: value },
                )
              }
              testId="drawing-description-input"
              value={draft.description}
            />
          </section>
        )}

          {draft.type === 'line' ? (
            <LineSection
              draft={draft}
              original={dialog.original}
              onChange={(nextDraft) => controller.updateDraft(nextDraft)}
            />
          ) : null}

          {draft.type === 'search_area' ? (
            <SearchAreaSection
              draft={draft}
              onChange={(nextDraft) => controller.updateDraft(nextDraft)}
            />
          ) : null}

          {draft.type === 'range_ring' ? (
            <RangeRingSection
              draft={draft}
              onChange={(nextDraft) => controller.updateDraft(nextDraft)}
            />
          ) : null}

          {draft.type === 'bearing_line' ? (
            <BearingLineSection
              draft={draft}
              original={dialog.original}
              saveError={bearingSaveError}
              onChange={(nextDraft) => controller.updateDraft(nextDraft)}
            />
          ) : null}

          {draft.type === 'search_sector' ? (
            <SearchSectorSection
              draft={draft}
              onChange={(nextDraft) => controller.updateDraft(nextDraft)}
            />
          ) : null}

        </fieldset>

          {/* The reason a save failed stays beside Save, in view however long the form is [DON-406]. */}
          <div className="sticky bottom-0 -mx-6 border-t border-stone-700 bg-stone-900/95 px-6 py-4 backdrop-blur">
            {runtimeError !== null ? <p className="mb-3 text-sm text-rose-300" data-testid="drawing-dialog-error" role="alert">{runtimeError}</p> : null}
            <div className="flex justify-between gap-3">
            <div>
              {dialog.mode === 'edit' ? (
                deleteConfirmationVisible ? (
                  <div
                    className="rounded-xl border border-rose-400/40 bg-rose-950/40 p-3 text-sm text-rose-100"
                    data-testid="drawing-delete-confirmation"
                  >
                    <p className="font-semibold">Retire this drawing?</p>
                    <p className="mt-1 text-xs text-rose-100/80">
                      This removes it from the active mission layer set. Its revisions and audit evidence remain retained in mission history.
                    </p>
                    <div className="mt-3 flex gap-2">
                      <button
                        className="rounded-lg border border-rose-300/50 bg-rose-400/20 px-3 py-1.5 text-xs font-semibold text-rose-50"
                        data-testid="drawing-delete-confirm-btn"
                        disabled={saving}
                        onClick={() => void controller.deleteSelectedDrawing()}
                        type="button"
                      >
                        Retire Drawing
                      </button>
                      <button
                        className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-1.5 text-xs font-semibold text-stone-200"
                        onClick={() => setDeleteConfirmationVisible(false)}
                        type="button"
                      >
                        Keep
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-sm text-rose-100"
                    data-testid="drawing-delete-btn"
                    disabled={saving}
                    onClick={() => setDeleteConfirmationVisible(true)}
                    type="button"
                  >
                    Retire
                  </button>
                )
              ) : null}
            </div>
            <div className="flex gap-3">
              <button
                className="rounded-lg border border-stone-600 bg-stone-950 px-4 py-2 text-sm text-stone-200"
                onClick={closeDialog}
                type="button"
              >
                Cancel
              </button>
              <button
                className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-100 disabled:opacity-50"
                data-testid="drawing-save-btn"
                disabled={saving || !isDrawingDraftSaveable(draft) || bearingSaveError !== null}
                onClick={() => void controller.saveDialog()}
                type="button"
              >
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
            </div>
          </div>
      </div>
    </DialogOverlay>
  )
}

function LineSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'line' }>
  readonly original: Drawing | undefined
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'line' }>) => void
}) {
  const distanceM = props.original === undefined ? calculatePolylineDistance(props.draft.points) : props.original.distance_m
  const trueBearing = props.original === undefined ? calculateEndpointBearing(props.draft.points) : Number.NaN
  const startPoint = props.draft.points[0]
  const endPoint = props.draft.points.at(-1)
  const bearings = props.original === undefined && startPoint !== undefined && Number.isFinite(trueBearing)
    ? resolveDrawingBearings(startPoint, props.draft.observationDate, 'true', trueBearing) : null
  const readout = props.original !== undefined
    ? props.original.label ?? 'Unavailable'
    : bearings === null ? 'Add a second point' : formatBearingReadout(bearings)

  return (
    <>
      <ReadOnlyGrid
        items={[
          {
            label: 'Distance',
            testId: 'drawing-line-distance-readout',
            value: distanceM === null ? 'Unavailable' : formatDialogDistance(distanceM),
          },
          {
            label: props.original === undefined ? 'Bearing to endpoint' : 'Recorded label',
            testId: 'drawing-line-bearing-readout',
            value: readout,
          },
          {
            label: 'End point',
            testId: 'drawing-line-endpoint-readout',
            value: startPoint !== undefined && endPoint !== undefined
              ? `${formatLonLat(endPoint)} from ${formatLonLat(startPoint)}`
              : 'Not set',
          },
        ]}
      />
      {props.original !== undefined ? <RecordedBearingNotice drawing={props.original} /> : (
        <>
          <Field
            label="Observation date"
            inputType="date"
            testId="drawing-line-observation-date"
            value={props.draft.observationDate}
            onChange={(observationDate) => props.onChange({ ...props.draft, observationDate })}
          />
          {bearings !== null ? <p className="text-sm text-stone-200">{describeDeclination(bearings.declination)}</p> : null}
        </>
      )}
    </>
  )
}

function SearchAreaSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'search_area' }>
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'search_area' }>) => void
}) {
  const areaSqM =
    props.draft.points.length >= 3 ? geodesicPolygonArea(closeRing(props.draft.points)) : 0

  return (
    <>
      <ReadOnlyGrid
        items={[
          { label: 'Area', value: `${areaSqM.toFixed(0)} m²` },
        ]}
      />
      <section className="grid gap-4 md:grid-cols-2">
        <Field
          label="Team"
          maxLength={120}
          onChange={(value) => props.onChange({ ...props.draft, team: value })}
          testId="drawing-search-area-team-input"
          value={props.draft.team}
        />
        <SelectField
          label="Status"
          onChange={(value) => props.onChange({ ...props.draft, status: value })}
          options={SEARCH_AREA_STATUSES}
          testId="drawing-search-area-status-input"
          value={props.draft.status}
        />
        <Field
          label="POA %"
          maxLength={8}
          onChange={(value) => props.onChange({ ...props.draft, poaPercent: value })}
          testId="drawing-search-area-poa-input"
          value={props.draft.poaPercent}
        />
        <Field
          label="Label Size"
          maxLength={8}
          onChange={(value) => props.onChange({ ...props.draft, labelFontSize: value })}
          testId="drawing-search-area-label-font-size-input"
          value={props.draft.labelFontSize}
        />
        <ColorPaletteInput
          label="Outline and Fill Colour"
          onChange={(value) => props.onChange({ ...props.draft, fillColor: value })}
          testId="drawing-search-area-fill-color-input"
          value={props.draft.fillColor}
        />
        <label className="flex items-center gap-3 rounded-xl border border-stone-700 bg-stone-950/60 px-3 py-3 text-sm text-stone-100">
          <input
            checked={props.draft.showLabel}
            className="h-5 w-5"
            data-testid="drawing-search-area-show-label-input"
            onChange={(event) =>
              props.onChange({ ...props.draft, showLabel: event.currentTarget.checked })
            }
            type="checkbox"
          />
          <span>
            <span className="block text-xs font-black uppercase tracking-[0.16em] text-stone-200">
              Show name on map
            </span>
            <span className="mt-1 block text-xs text-stone-400">
              Hide this when many search areas would clutter the map.
            </span>
          </span>
        </label>
        <Field
          label="Terrain"
          maxLength={120}
          onChange={(value) => props.onChange({ ...props.draft, terrain: value })}
          testId="drawing-search-area-terrain-input"
          value={props.draft.terrain}
        />
      </section>
      <TextAreaField
        label="Notes"
        maxLength={2_000}
        onChange={(value) => props.onChange({ ...props.draft, notes: value })}
        testId="drawing-search-area-notes-input"
        value={props.draft.notes}
      />
    </>
  )
}

/** Incomplete recorded inputs still allow a descriptive edit. */
function UnavailableDrawingShape({ missingCenter }: { missingCenter: boolean }) {
  const reason = missingCenter ? 'The original centre is unavailable.' : 'The saved shape settings cannot be used.'
  return <p role="alert">{reason} You can edit the name and description. To change the shape, draw a new one.</p>
}

function RangeRingSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'range_ring' }>
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'range_ring' }>) => void
}) {
  if (props.draft.center === null || props.draft.textOnly || props.draft.lpbCategory === null) {
    return <UnavailableDrawingShape missingCenter={props.draft.center === null} />
  }
  const ringCategory = LPB_CATEGORIES[props.draft.lpbCategory]

  return (
    <>
      <section>
        <p className="text-xs uppercase tracking-[0.2em] text-stone-300">Ring Template</p>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {(['manual', 'lpb'] as const).map((mode) => (
            <label
              className={`rounded-xl border px-3 py-2 text-sm ${
                props.draft.mode === mode
                  ? 'border-amber-300 bg-amber-300/10 text-amber-100'
                  : 'border-stone-700 bg-stone-950 text-stone-200'
              }`}
              data-testid={`drawing-range-ring-mode-${mode}`}
              key={mode}
            >
              <input
                checked={props.draft.mode === mode}
                className="sr-only"
                name="range-ring-mode"
                onChange={() => props.onChange({ ...props.draft, mode })}
                type="radio"
                value={mode}
              />
              {mode === 'manual' ? 'Custom radius' : 'LPB template'}
            </label>
          ))}
        </div>
      </section>

      {props.draft.mode === 'manual' ? (
        <section className="grid gap-4 md:grid-cols-2">
          <Field
            label="Radius (m)"
            onChange={(value) => props.onChange({ ...props.draft, manualRadiusM: value })}
            required={props.draft.manualRadiusM.trim() === ''}
            requiredTestId="drawing-range-ring-radius-required"
            testId="drawing-range-ring-radius-input"
            value={props.draft.manualRadiusM}
          />
          <Field
            label="Ring Count"
            inputType="number"
            max={MAX_MANUAL_RANGE_RING_COUNT}
            min={1}
            onChange={(value) => props.onChange({ ...props.draft, manualRingCount: value })}
            testId="drawing-range-ring-count-input"
            value={props.draft.manualRingCount}
          />
        </section>
      ) : (
        <>
          <SelectField
            label="LPB Category"
            onChange={(value) => props.onChange({ ...props.draft, lpbCategory: value })}
            options={Object.keys(LPB_CATEGORIES) as Array<keyof typeof LPB_CATEGORIES>}
            renderLabel={(value) => LPB_CATEGORIES[value].label}
            testId="drawing-range-ring-lpb-category-input"
            value={props.draft.lpbCategory}
          />
          <div className="rounded-2xl border border-stone-700 bg-stone-950/60 p-4">
            <p className="text-xs uppercase tracking-[0.2em] text-stone-300">LPB Distances</p>
            <div className="mt-3 grid gap-2 md:grid-cols-4">
              {LPB_PERCENTILE_ORDER.map((percentile) => (
                <div className="rounded-xl border border-stone-800 bg-stone-900/70 px-3 py-2" key={percentile}>
                  <p className="text-xs font-bold text-stone-200">
                    <span style={{ color: LPB_RING_COLORS[percentile] }}>{percentile.slice(1)}%</span>
                  </p>
                  <p className="mt-1 text-sm text-stone-100">
                    {formatDistance(ringCategory.distances[percentile])}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </>
  )
}

function BearingLineSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'bearing_line' }>
  readonly original: Drawing | undefined
  readonly saveError: string | null
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'bearing_line' }>) => void
}) {
  if (props.draft.origin === null) {
    return props.original === undefined ? null : <RecordedBearingNotice drawing={props.original} showLabel />
  }
  const retainsRecordedBearing = props.original !== undefined && bearingLineHasSameInputs(props.draft, props.original)
  const bearingInput = props.draft.inputBearing.trim()
  const bearingNumber = Number(bearingInput)
  const bearingIsValid =
    bearingInput !== '' && Number.isFinite(bearingNumber) && bearingNumber >= 0 && bearingNumber <= 360
  const bearings = bearingIsValid && !retainsRecordedBearing
    ? resolveDrawingBearings(props.draft.origin, props.draft.observationDate, props.draft.inputBearingType, bearingNumber)
    : null
  const conversion = bearings === null ? 'Enter 0°–360° for conversion.'
    : bearings.trueBearing === null ? describeDeclination(bearings.declination)
    : `${formatBearingReadout(bearings)} (${describeDeclination(bearings.declination)})`

  return (
    <>
      <ReadOnlyGrid
        items={[
          { label: 'Origin', value: `${props.draft.origin[1].toFixed(5)}, ${props.draft.origin[0].toFixed(5)}` },
          { label: 'Distance', value: props.draft.distanceM === '' ? 'Not set' : `${props.draft.distanceM} m` },
        ]}
      />
      <section className="grid gap-4 md:grid-cols-3">
        <SelectField
          label="Bearing Type"
          onChange={(value) => props.onChange({ ...props.draft, inputBearingType: value })}
          options={['true', 'magnetic'] as const}
          renderLabel={(value) => (value === 'true' ? 'True' : 'Magnetic')}
          testId="drawing-bearing-type-input"
          value={props.draft.inputBearingType}
        />
        <Field
          label="Bearing (°)"
          onChange={(value) => props.onChange({ ...props.draft, inputBearing: value })}
          testId="drawing-bearing-input"
          value={props.draft.inputBearing}
        />
        <Field
          label="Distance (m)"
          onChange={(value) => props.onChange({ ...props.draft, distanceM: value })}
          testId="drawing-bearing-distance-input"
          value={props.draft.distanceM}
        />
      </section>
      <Field
        label="Observation date"
        inputType="date"
        testId="drawing-bearing-observation-date"
        value={props.draft.observationDate}
        onChange={(observationDate) => props.onChange({ ...props.draft, observationDate })}
      />
      {props.original !== undefined && !retainsRecordedBearing
        ? <p className="text-sm text-amber-200">Saving these bearing changes will update the plotted line.</p>
        : null}
      {retainsRecordedBearing && props.original !== undefined ? <RecordedBearingNotice drawing={props.original} showLabel /> : (
        <div className="rounded-2xl border border-stone-700 bg-stone-950/60 p-4 text-sm text-stone-200">
          <p className="text-xs uppercase tracking-[0.2em] text-stone-300">Bearing Conversion</p>
          <p className="mt-2" data-testid="drawing-bearing-conversion">{conversion}</p>
          {bearingIsValid && props.saveError !== null && !conversion.includes(props.saveError)
            ? <p className="mt-2 text-amber-100" role="status">{props.saveError}</p>
            : null}
        </div>
      )}
    </>
  )
}

/** Shows the retained label and its provenance without generating a new conversion. */
function RecordedBearingNotice({ drawing, showLabel = false }: { readonly drawing: Drawing; readonly showLabel?: boolean }) {
  const metadata = readLineMetadata(drawing)
  const notice = getDrawingBearingNotice(drawing, metadata)
  const recorded = readRecordedDeclination(drawing.type, metadata)
  return (
    <div className="space-y-2 text-sm text-stone-200">
      {notice !== null ? (
        <p className="rounded-lg border border-amber-500/50 px-3 py-2 text-amber-100" data-testid="drawing-bearing-warning" role="status">
          <strong>{notice.badge}. </strong>{notice.detail}
        </p>
      ) : null}
      {showLabel && drawing.label !== null ? <p>Recorded label: {drawing.label}</p> : null}
      {recorded?.degreesEast != null ? <p>{describeDeclination(recorded)}</p> : null}
    </div>
  )
}

/** Formats the available sides of a true/magnetic conversion. */
function formatBearingReadout({ trueBearing, magneticBearing }: ReturnType<typeof resolveDrawingBearings>): string {
  const trueLabel = trueBearing === null ? 'True unavailable' : `True ${formatBearingDegrees(trueBearing)}°`
  return magneticBearing === null ? trueLabel : `${trueLabel} / Magnetic ${formatBearingDegrees(magneticBearing)}°`
}

function SearchSectorSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'search_sector' }>
  readonly onChange: (
    draft: DrawingDraftUpdate<Extract<DrawingDraft, { type: 'search_sector' }>>,
  ) => void
}) {
  if (props.draft.center === null || props.draft.textOnly) {
    return <UnavailableDrawingShape missingCenter={props.draft.center === null} />
  }
  const gridReference = formatGridReference(props.draft.center)

  return (
    <>
      <ReadOnlyGrid
        items={[
          { label: 'Irish Grid', value: gridReference, testId: 'drawing-sector-grid-readout' },
        ]}
      />
      <section className="grid gap-4 md:grid-cols-3">
        <Field
          label="Start Bearing (°)"
          onChange={(value) =>
            props.onChange((current) =>
              current.type === 'search_sector'
                ? { ...current, startBearing: value }
                : props.draft,
            )
          }
          testId="drawing-sector-start-input"
          value={props.draft.startBearing}
        />
        <Field
          label="End Bearing (°)"
          onChange={(value) =>
            props.onChange((current) =>
              current.type === 'search_sector'
                ? { ...current, endBearing: value }
                : props.draft,
            )
          }
          testId="drawing-sector-end-input"
          value={props.draft.endBearing}
        />
        <Field
          label="Radius (m)"
          onChange={(value) =>
            props.onChange((current) =>
              current.type === 'search_sector'
                ? { ...current, radiusM: value }
                : props.draft,
            )
          }
          testId="drawing-sector-radius-input"
          value={props.draft.radiusM}
        />
      </section>
    </>
  )
}

function TextLabelSection(props: {
  readonly draft: Extract<DrawingDraft, { type: 'text_label' }>
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'text_label' }>) => void
}) {
  return (
    <>
      <TextAreaField
        label="Text"
        savedLimit={SAVED_NAME_LIMIT}
        onChange={(value) => props.onChange({ ...props.draft, text: value })}
        testId="drawing-text-label-text-input"
        value={props.draft.text}
      />
      <section className="grid gap-4 md:grid-cols-2">
        <Field
          label="Font Size"
          onChange={(value) => props.onChange({ ...props.draft, fontSize: value })}
          testId="drawing-text-label-font-size-input"
          value={props.draft.fontSize}
        />
      </section>
      <ColorPaletteInput
        label="Color"
        onChange={(value) => props.onChange({ ...props.draft, color: value })}
        testId="drawing-text-label-color-input"
        value={props.draft.color}
      />
    </>
  )
}

function Field(props: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly inputType?: 'text' | 'number' | 'date'
  readonly min?: number
  readonly max?: number
  readonly maxLength?: number | undefined
  /** The save step's limit for this text; the field says so when it is passed [DON-478]. */
  readonly savedLimit?: number
  readonly required?: boolean
  readonly requiredTestId?: string
}) {
  const required = props.required ?? false
  const tooLong = describeFieldOverLimit(props)

  return (
    <label className="block text-sm text-stone-200">
      <span className={`text-xs uppercase tracking-[0.2em] ${required ? 'text-rose-300' : 'text-stone-300'}`}>
        {props.label}
        {required ? (
          <span
            className="ml-2 rounded border border-rose-200 bg-rose-600 px-1.5 py-0.5 text-[10px] font-black text-white"
            data-testid={props.requiredTestId}
          >
            Required
          </span>
        ) : null}
      </span>
      <input
        className={`mt-2 w-full rounded-lg border bg-stone-950 px-3 py-2 text-sm text-stone-100 ${
          required ? 'border-rose-400 shadow-[0_0_0_1px_rgba(251,113,133,0.35)]' : 'border-stone-700'
        }`}
        data-testid={props.testId}
        max={props.max}
        maxLength={props.savedLimit ?? props.maxLength}
        min={props.min}
        onChange={(event) => props.onChange(event.target.value)}
        aria-invalid={tooLong !== null || undefined}
        type={props.inputType ?? 'text'}
        value={props.value}
      />
      {tooLong !== null ? <span className="mt-1 block text-xs text-rose-300" role="alert">{tooLong}</span> : null}
    </label>
  )
}

/** Says when a field holds more than its save step accepts. */
function describeFieldOverLimit(props: {
  readonly label: string
  readonly value: string
  readonly savedLimit?: number
}): string | null {
  return props.savedLimit === undefined ? null
    : describeSavedTextOverLimit(props.label, props.value.trim(), props.savedLimit)
}

function TextAreaField(props: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly maxLength?: number | undefined
  /** The save step's limit for this text; the field says so when it is passed [DON-478]. */
  readonly savedLimit?: number
}) {
  const tooLong = describeFieldOverLimit(props)
  return (
    <label className="block text-sm text-stone-200">
      <span className="text-xs uppercase tracking-[0.2em] text-stone-300">{props.label}</span>
      <textarea
        aria-invalid={tooLong !== null || undefined}
        className="mt-2 min-h-28 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
        data-testid={props.testId}
        maxLength={props.savedLimit ?? props.maxLength}
        onChange={(event) => props.onChange(event.target.value)}
        value={props.value}
      />
      {tooLong !== null ? <span className="mt-1 block text-xs text-rose-300" role="alert">{tooLong}</span> : null}
    </label>
  )
}

function SelectField<TOption extends string>(props: {
  readonly label: string
  readonly value: TOption
  readonly onChange: (value: TOption) => void
  readonly options: readonly TOption[]
  readonly testId: string
  readonly renderLabel?: (value: TOption) => string
}) {
  return (
    <label className="block text-sm text-stone-200">
      <span className="text-xs uppercase tracking-[0.2em] text-stone-300">{props.label}</span>
      <select
        className="mt-2 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
        data-testid={props.testId}
        onChange={(event) => props.onChange(event.target.value as TOption)}
        value={props.value}
      >
        {props.options.map((option) => (
          <option key={option} value={option}>
            {props.renderLabel?.(option) ?? option}
          </option>
        ))}
      </select>
    </label>
  )
}

function ReadOnlyGrid(props: {
  readonly items: readonly { label: string; value: string; testId?: string }[]
}) {
  return (
    <section className="grid gap-4 md:grid-cols-2">
      {props.items.map((item) => (
        <div
          className="rounded-2xl border border-stone-700 bg-stone-950/60 p-4"
          data-testid={item.testId}
          key={item.label}
        >
          <p className="text-xs uppercase tracking-[0.2em] text-stone-300">{item.label}</p>
          <p className="mt-2 text-sm text-stone-100">{item.value}</p>
        </div>
      ))}
    </section>
  )
}

function calculatePolylineDistance(points: readonly (readonly [number, number])[]): number {
  let distance = 0
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!
    const next = points[index]!
    const [lon1, lat1] = previous
    const [lon2, lat2] = next
    distance += geodesicDistance(lon1, lat1, lon2, lat2)
  }

  return distance
}

function calculateEndpointBearing(points: readonly (readonly [number, number])[]): number {
  const startPoint = points[0]
  const endPoint = points.at(-1)
  if (startPoint === undefined || endPoint === undefined || points.length < 2) {
    return Number.NaN
  }

  // A null bearing (identical start/end) is surfaced as NaN, which the existing
  // Number.isFinite guards downstream already render as a blank bearing.
  return geodesicBearing(startPoint[0], startPoint[1], endPoint[0], endPoint[1]) ?? Number.NaN
}

function formatLonLat(point: readonly [number, number]): string {
  return `${point[1].toFixed(5)}, ${point[0].toFixed(5)}`
}

function formatDialogDistance(distanceM: number): string {
  try {
    return formatDistance(distanceM)
  } catch {
    return 'Distance unavailable — geometry exceeds the safe display range.'
  }
}

function closeRing(points: readonly (readonly [number, number])[]): readonly (readonly [number, number])[] {
  const first = points[0]
  if (first === undefined) {
    return points
  }

  const last = points.at(-1) ?? first
  if (first[0] === last[0] && first[1] === last[1]) {
    return points
  }

  return [...points, first]
}

function formatGridReference(point: readonly [number, number]): string {
  const [longitude, latitude] = point
  if (!isWithinIreland(latitude, longitude)) {
    return 'Outside Ireland'
  }

  const [easting, northing] = wgs84ToTM65(latitude, longitude)
  return formatIrishGridReference(easting, northing)
}

const DRAWING_DIALOG_TITLES: Record<DrawingDraft['type'], string> = {
  line: 'Line Details',
  search_area: 'Search Area Details',
  range_ring: 'Range Ring Details',
  bearing_line: 'Bearing Line Details',
  search_sector: 'Search Sector Details',
  text_label: 'Text Label Details',
}
