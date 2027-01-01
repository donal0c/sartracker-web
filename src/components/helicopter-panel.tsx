import { useMemo, useState } from 'react'
import { sameAircraftRecord, validAircraftHeading } from '../../shared/helicopter-record.mjs'

import type {
  Helicopter,
  HelicopterSlotKey,
} from '../infrastructure/mission-store/tauri-mission-store'
import { useHelicopterStore } from '../features/helicopters/helicopter-store'
import { selectHelicopterPanelSlots } from '../features/helicopters/helicopter-panel-slots'
import {
  HELICOPTER_LAST_UPDATE_ERROR,
  isNewHelicopterObservation,
  parseHelicopterLastUpdate,
  type HelicopterObservation,
} from '../features/helicopters/helicopter-observation-time'

const SLOT_CONFIG: readonly {
  readonly slotKey: HelicopterSlotKey
  readonly title: string
  readonly color: string
}[] = [
  { slotKey: 'slot_1', title: 'Rescue 118', color: 'bg-rose-400' },
  { slotKey: 'slot_2', title: 'Rescue 115', color: 'bg-emerald-400' },
  { slotKey: 'slot_3', title: 'Air Corps 1', color: 'bg-sky-400' },
  { slotKey: 'slot_4', title: 'Air Corps 2', color: 'bg-fuchsia-400' },
]

const FIELDS = [
  ['call_sign', 'Call Sign'],
  ['hex_id', 'HEX ID'],
  ['lat', 'Latitude'],
  ['lon', 'Longitude'],
  ['altitude', 'Altitude'],
  ['speed', 'Speed'],
  ['heading', 'Heading'],
  ['last_update', 'Last Update'],
] as const satisfies readonly (readonly [keyof Helicopter, string])[]

const OPTIONAL_NUMBER_FIELDS = ['altitude', 'speed', 'heading'] as const

/**
 * Last Update follows the saved row until the operator edits that field. Edits are
 * counted so re-entering the same time during a save still counts as a new entry.
 */
type HelicopterDraftState = Readonly<Record<typeof FIELDS[number][0], string>> & {
  readonly lastUpdateEdits: number
  readonly original: Helicopter | null
}

/** Keep drafts local to this mission, including when a previous write finishes late. */
export function HelicopterPanel() {
  const activeMissionId = useHelicopterStore((state) => state.activeMissionId)
  return <MissionHelicopterPanel key={activeMissionId} activeMissionId={activeMissionId} />
}

/** Untouched slots always read the latest saved data. Only edits live in local state. */
function MissionHelicopterPanel({ activeMissionId }: { activeMissionId: string | null }) {
  const controller = useHelicopterStore((state) => state.controller)
  const helicopters = useHelicopterStore((state) => state.helicopters)
  const loading = useHelicopterStore((state) => state.loading)
  const loadError = useHelicopterStore((state) => state.loadError)
  const saving = useHelicopterStore((state) => state.saving)
  const clearingSlot = useHelicopterStore((state) => state.clearingSlot)
  const error = useHelicopterStore((state) => state.error)
  const [edits, setEdits] = useState<Partial<Record<HelicopterSlotKey, HelicopterDraftState>>>({})
  const [expandedSlots, setExpandedSlots] = useState<Set<HelicopterSlotKey>>(new Set())
  const [showEmptySlots, setShowEmptySlots] = useState(false)
  const [confirmClear, setConfirmClear] = useState<Helicopter | null>(null)

  const helicoptersBySlot = useMemo(
    () => new Map(helicopters.map((helicopter) => [helicopter.slot_key, helicopter])),
    [helicopters],
  )

  const slotVisibility = useMemo(
    () =>
      selectHelicopterPanelSlots({
        assignedSlots: helicopters.map((helicopter) => helicopter.slot_key),
        showEmptySlots,
      }),
    [helicopters, showEmptySlots],
  )

  if (loading || loadError != null || !activeMissionId || !controller) {
    return (
      <section data-testid="helicopter-panel" className="p-4 text-sm">
        <h3>Helicopters</h3>
        {loadError == null ? <p>{activeMissionId ? 'Checking assigned aircraft…' : 'Open a mission to see assigned aircraft.'}</p> : (
          <div className="text-amber-300" role="alert">
            <p>Assignments unknown. Aircraft may be missing from the map. {loadError}</p>
            <button type="button" className="sar-button mt-2 p-2" data-testid="helicopter-retry"
              disabled={loading || !controller} onClick={() => void controller?.refreshMission(activeMissionId)}>
              {loading ? 'Checking…' : 'Retry helicopter list'}
            </button>
          </div>
        )}
      </section>
    )
  }

  return (
    <section
      className="rounded-2xl border border-stone-800/60 bg-stone-950/30 p-4 text-sm"
      data-testid="helicopter-panel"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[13px] font-semibold uppercase tracking-wider text-stone-400">
            Helicopters
          </h3>
          <p className="mt-1 text-xs text-stone-400">
            Reserve up to four aviation slots with operational position details.
          </p>
        </div>
        <span className="rounded-full border border-stone-800 bg-stone-900 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-stone-400">
          {helicopters.length} ACTIVE
        </span>
      </div>

      {slotVisibility.assignedCount === 0 && !showEmptySlots ? (
        <p
          className="mt-4 rounded-xl border border-dashed border-stone-800/70 bg-stone-900/20 px-4 py-3 text-xs text-stone-400"
          data-testid="helicopter-empty-state"
        >
          No helicopters assigned. Aviation slots stay hidden until you add one.
        </p>
      ) : null}

      <div className="mt-4 grid gap-3">
        {SLOT_CONFIG.filter((slot) => slotVisibility.visibleSlots.includes(slot.slotKey) || edits[slot.slotKey]?.original).map((slot) => {
          const helicopter = helicoptersBySlot.get(slot.slotKey) ?? null
          const values = currentDraft(edits[slot.slotKey], helicopter)
          const conflict = !sameAircraftRecord(values.original, helicopter)
          const heading = values.heading.trim()
          const headingInvalid = heading !== '' &&
            (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(heading) || !validAircraftHeading(Number(heading)))
          const identityChange = helicopter !== null && (values.call_sign.trim() !== helicopter.call_sign ||
            normalizeString(values.hex_id) !== helicopter.hex_id)
          const lastUpdateInvalid = !isLastUpdateValue(values)
          const coordinatesInvalid =
            !isCoordinateValue(values.lat, -90, 90) || !isCoordinateValue(values.lon, -180, 180)
          const invalidNumberLabels = FIELDS
            .filter(([field]) => OPTIONAL_NUMBER_FIELDS.some((optional) => optional === field) &&
              !isOptionalNumberValue(values[field]))
            .map(([, label]) => label)
          const observationInvalid = coordinatesInvalid || invalidNumberLabels.length > 0 || headingInvalid
          const observationChanged = helicopter !== null && !observationInvalid &&
            isNewHelicopterObservation(helicopter, draftObservation(values))
          const usesEnteredLastUpdate = values.lastUpdateEdits > 0 && values.last_update.trim() !== ''
          const saveDisabled =
            conflict ||
            controller === null ||
            activeMissionId === null ||
            loading ||
            saving ||
            !isRequiredText(values.call_sign) ||
            observationInvalid ||
            lastUpdateInvalid

          const isExpanded = expandedSlots.has(slot.slotKey)
          const summaryText = helicopter === null
            ? 'Empty slot'
            : `${helicopter.call_sign} @ ${helicopter.lat.toFixed(2)}°N`

          return (
            <div
              className="rounded-xl border border-stone-800/70 bg-stone-900/30 p-4"
              data-testid={`helicopter-slot-${slot.slotKey}`}
              key={slot.slotKey}
            >
              <button
                className="flex w-full items-center justify-between gap-3 text-left"
                data-testid={`helicopter-toggle-${slot.slotKey}`}
                onClick={() => {
                  setConfirmClear(null)
                  setExpandedSlots((current) => {
                    const next = new Set(current)
                    if (next.has(slot.slotKey)) {
                      next.delete(slot.slotKey)
                    } else {
                      next.add(slot.slotKey)
                    }
                    return next
                  })
                }}
                type="button"
              >
                <div className="flex items-center gap-3">
                  <span className={`h-3 w-3 rounded-full ${slot.color}`} />
                  <div className="min-w-0 break-words">
                    <p className="text-[13px] font-semibold text-stone-100">{helicopter ? `${slot.title} slot` : slot.title}</p>
                    <p className="text-[11px] text-stone-300">{summaryText}</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`text-[11px] font-bold uppercase tracking-wider ${helicopter === null ? 'text-stone-300' : 'text-emerald-300'}`}>
                    {helicopter === null ? 'EMPTY' : 'SET'}
                  </span>
                  <svg
                    className={`h-4 w-4 text-stone-300 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    viewBox="0 0 24 24"
                  >
                    <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
              </button>

              {isExpanded ? (
              <>
              {conflict ? (
                <div role="alert" className="mt-2 break-words text-xs text-amber-300">
                  The saved slot changed. Your draft is below. {helicopter
                    ? `Now saved: ${helicopter.call_sign}, ${helicopter.lat}, ${helicopter.lon}.`
                    : 'This slot is now empty.'} Copy any details you need before discarding.
                  <button type="button" className="sar-button mt-2 p-2" disabled={saving}
                    data-testid={`helicopter-discard-${slot.slotKey}`} onClick={() => finishEdit(slot.slotKey, null)}>
                    Discard draft and show saved slot
                  </button>
                </div>
              ) : null}
              <fieldset disabled={loading || clearingSlot === slot.slotKey} className="mt-3 grid min-w-0 gap-2 sm:grid-cols-2">
                {FIELDS.map(([field, label]) => (
                  <label key={field} className="grid gap-1 text-[11px] font-medium text-stone-300">
                    <span>{label}</span>
                    <input
                      className="w-full min-w-0 rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
                      data-testid={`helicopter-${field.replace('_', '-')}-${slot.slotKey}`}
                      onChange={(event) => updateDraft(slot.slotKey, values, field, event.target.value)}
                      value={values[field]}
                    />
                  </label>
                ))}
              </fieldset>

              {identityChange && !conflict ? (
                <p className="mt-2 break-words text-xs text-amber-300">
                  This corrects the identity of {helicopter.call_sign}. For a different aircraft, clear the slot first, then add it.
                </p>
              ) : null}
              <div className="mt-3 flex gap-2">
                <button
                  className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-40"
                  data-testid={`helicopter-save-${slot.slotKey}`}
                  disabled={saveDisabled}
                  onClick={() => void saveSlot(slot.slotKey, values)}
                  type="button"
                >
                  {identityChange ? 'Correct same aircraft' : helicopter ? 'Update aircraft' : 'Save slot'}
                </button>
                <button
                  className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-40"
                  data-testid={`helicopter-clear-${slot.slotKey}`}
                  disabled={conflict || helicopter === null || saving}
                  onClick={() => setConfirmClear(helicopter)}
                  type="button"
                >
                  Clear
                </button>
              </div>
              {helicopter && confirmClear === helicopter && !conflict ? (
                <div className="mt-2 break-words text-xs text-amber-300">
                  Remove {helicopter.call_sign} from the map and discard any edits to this slot?
                  <div className="mt-2 flex gap-2">
                    <button className="sar-button p-2" type="button" onClick={() => setConfirmClear(null)}>Cancel</button>
                    <button className="sar-button p-2" type="button" disabled={saving}
                      data-testid={`helicopter-confirm-clear-${slot.slotKey}`} onClick={() => void clearSlot(helicopter)}>
                      Confirm clear
                    </button>
                  </div>
                </div>
              ) : null}
              {headingInvalid && !invalidNumberLabels.includes('Heading') ? (
                <p className="mt-2 text-xs text-amber-300">Heading must be between 0 and 360 degrees, or blank.</p>
              ) : null}
              {coordinatesInvalid ? (
                <p className="mt-2 text-xs text-amber-300">
                  Enter a valid latitude/longitude before saving this slot.
                </p>
              ) : null}
              {invalidNumberLabels.map((label) => (
                <p key={label} className="mt-2 text-xs text-amber-300">
                  {label} must be a number without units. Correct it, or clear it if it is not known.
                </p>
              ))}
              {lastUpdateInvalid ? (
                <p className="mt-2 text-xs text-amber-300">{HELICOPTER_LAST_UPDATE_ERROR}</p>
              ) : observationChanged ? (
                <p className="mt-2 text-xs text-stone-300">
                  {usesEnteredLastUpdate
                    ? 'Position details changed. They will be saved with the Last Update you entered. Clear it to use the time you save.'
                    : 'Position details changed. Last Update will be set to the time you save, unless you enter a time.'}
                </p>
              ) : null}
              </>
              ) : null}
            </div>
          )
        })}
      </div>

      {showEmptySlots ? (
        <button
          className="mt-3 w-full rounded-lg border border-stone-800 bg-stone-900/40 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-stone-400 transition-colors hover:text-stone-200"
          data-testid="helicopter-hide-empty-slots"
          onClick={() => setShowEmptySlots(false)}
          type="button"
        >
          Hide empty slots
        </button>
      ) : slotVisibility.hiddenEmptyCount > 0 ? (
        <button
          className="mt-3 w-full rounded-lg border border-stone-800 bg-stone-900/40 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-stone-300 transition-colors hover:text-stone-100"
          data-testid="helicopter-add-slot"
          onClick={() => setShowEmptySlots(true)}
          type="button"
        >
          {slotVisibility.assignedCount === 0 ? 'Add helicopter' : 'Add another helicopter'} (
          {slotVisibility.hiddenEmptyCount} slot{slotVisibility.hiddenEmptyCount === 1 ? '' : 's'} free)
        </button>
      ) : null}

      {error !== null ? (
        <p className="mt-3 text-sm text-rose-300" data-testid="helicopter-error">
          {error}
        </p>
      ) : null}
    </section>
  )

  /** Keep each keystroke on top of the latest edit for this slot. */
  function updateDraft(
    slotKey: HelicopterSlotKey,
    values: HelicopterDraftState,
    field: typeof FIELDS[number][0],
    value: string,
  ): void {
    setConfirmClear(null)
    setEdits((current) => {
      const draft = current[slotKey] ?? values
      return {
        ...current,
        [slotKey]: {
          ...draft,
          [field]: value,
          lastUpdateEdits: draft.lastUpdateEdits + (field === 'last_update' ? 1 : 0),
        },
      }
    })
  }

  /**
   * Clear retires the whole draft. Save keeps edits typed since submission, but a
   * Last Update that was just saved belongs to that save, not to the next one.
   */
  function finishEdit(slotKey: HelicopterSlotKey, saved: Helicopter | null): void {
    setEdits((current) => {
      const draft = current[slotKey]
      if (!draft) return current
      if (saved && draft !== edits[slotKey]) {
        const lastUpdateEdits = draft.lastUpdateEdits === (edits[slotKey]?.lastUpdateEdits ?? 0) ? 0 : draft.lastUpdateEdits
        return { ...current, [slotKey]: { ...draft, original: saved, lastUpdateEdits } }
      }
      const next = { ...current }
      delete next[slotKey]
      return next
    })
  }

  /** Save the form exactly as it was when the operator clicked Save slot. */
  async function saveSlot(slotKey: HelicopterSlotKey, draft: HelicopterDraftState): Promise<void> {
    if (controller === null) {
      return
    }

    setConfirmClear(null)
    const result = await controller.upsertSlot({
      expected: draft.original,
      id: draft.original?.id ?? null,
      slot_key: slotKey,
      call_sign: draft.call_sign.trim(),
      hex_id: normalizeString(draft.hex_id),
      ...draftObservation(draft),
      ...(draft.lastUpdateEdits > 0 ? { last_update: normalizeString(draft.last_update) } : {}),
    })
    if (result !== null) finishEdit(slotKey, result)
  }

  async function clearSlot(helicopter: Helicopter): Promise<void> {
    if (controller === null) {
      return
    }

    setConfirmClear(null)
    if (await controller.clearSlot(helicopter.slot_key, helicopter)) finishEdit(helicopter.slot_key, null)
  }
}

/** Use the same keys to build and render the complete set of text inputs. */
function slotDraft(helicopter: Helicopter | null): HelicopterDraftState {
  return {
    ...Object.fromEntries(FIELDS.map(([field]) => [field, String(helicopter?.[field] ?? '')])),
    lastUpdateEdits: 0,
    original: helicopter,
  } as HelicopterDraftState
}

/** Keep the sighting time tied to the draft's original aircraft even if the slot changes. */
function currentDraft(
  draft: HelicopterDraftState | undefined,
  helicopter: Helicopter | null,
): HelicopterDraftState {
  if (draft === undefined) return slotDraft(helicopter)
  return draft.lastUpdateEdits > 0 ? draft : { ...draft, last_update: draft.original?.last_update ?? '' }
}

/** Read the observed position details exactly as Save slot submits them. */
function draftObservation(draft: HelicopterDraftState): HelicopterObservation {
  return {
    lat: parseNumber(draft.lat),
    lon: parseNumber(draft.lon),
    altitude: parseOptionalNumber(draft.altitude),
    speed: parseOptionalNumber(draft.speed),
    heading: parseOptionalNumber(draft.heading),
  }
}

/** Only an edited, non-blank Last Update is submitted, so only that needs to be readable. */
function isLastUpdateValue(draft: HelicopterDraftState): boolean {
  return draft.lastUpdateEdits === 0 || draft.last_update.trim() === '' ||
    parseHelicopterLastUpdate(draft.last_update) !== null
}

function parseNumber(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function parseOptionalNumber(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '') {
    return null
  }

  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/** A blank flight detail is allowed; unreadable text must be corrected, not saved as blank. */
function isOptionalNumberValue(value: string): boolean {
  return Number.isFinite(Number(value.trim()))
}

function normalizeString(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function isRequiredText(value: string): boolean {
  return value.trim() !== ''
}

function isCoordinateValue(value: string, min: number, max: number): boolean {
  const trimmed = value.trim()
  if (trimmed === '') {
    return false
  }

  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= min && parsed <= max
}
