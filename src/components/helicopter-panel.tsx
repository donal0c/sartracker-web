import { useMemo, useState } from 'react'

import type {
  Helicopter,
  HelicopterSlotKey,
} from '../infrastructure/mission-store/tauri-mission-store'
import { useHelicopterStore } from '../features/helicopters/helicopter-store'
import { selectHelicopterPanelSlots } from '../features/helicopters/helicopter-panel-slots'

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
  const saving = useHelicopterStore((state) => state.saving)
  const error = useHelicopterStore((state) => state.error)
  const [edits, setEdits] = useState<Partial<Record<HelicopterSlotKey, HelicopterDraftState>>>({})
  const saved = useMemo(() => createDraftStateFromHelicopters(helicopters), [helicopters])
  const drafts = { ...saved, ...edits }
  const [expandedSlots, setExpandedSlots] = useState<Set<HelicopterSlotKey>>(new Set())
  const [showEmptySlots, setShowEmptySlots] = useState(false)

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
        {SLOT_CONFIG.filter((slot) => slotVisibility.visibleSlots.includes(slot.slotKey)).map((slot) => {
          const helicopter = helicoptersBySlot.get(slot.slotKey) ?? null
          const draft = drafts[slot.slotKey]
          const values = draft
          const saveDisabled =
            controller === null ||
            activeMissionId === null ||
            loading ||
            saving ||
            !isRequiredText(values.call_sign) ||
            !isCoordinateValue(values.lat, -90, 90) ||
            !isCoordinateValue(values.lon, -180, 180)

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
                  <div>
                    <p className="text-[13px] font-semibold text-stone-100">{slot.title}</p>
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
              <fieldset disabled={loading} className="mt-3 grid min-w-0 gap-2 sm:grid-cols-2">
                <Field
                  label="Call Sign"
                  testId={`helicopter-call-sign-${slot.slotKey}`}
                  value={values.call_sign}
                  onChange={(value) => updateDraft(slot.slotKey, 'call_sign', value)}
                />
                <Field
                  label="HEX ID"
                  testId={`helicopter-hex-id-${slot.slotKey}`}
                  value={values.hex_id}
                  onChange={(value) => updateDraft(slot.slotKey, 'hex_id', value)}
                />
                <Field
                  label="Latitude"
                  testId={`helicopter-lat-${slot.slotKey}`}
                  value={values.lat}
                  onChange={(value) => updateDraft(slot.slotKey, 'lat', value)}
                />
                <Field
                  label="Longitude"
                  testId={`helicopter-lon-${slot.slotKey}`}
                  value={values.lon}
                  onChange={(value) => updateDraft(slot.slotKey, 'lon', value)}
                />
                <Field
                  label="Altitude"
                  testId={`helicopter-altitude-${slot.slotKey}`}
                  value={values.altitude}
                  onChange={(value) => updateDraft(slot.slotKey, 'altitude', value)}
                />
                <Field
                  label="Speed"
                  testId={`helicopter-speed-${slot.slotKey}`}
                  value={values.speed}
                  onChange={(value) => updateDraft(slot.slotKey, 'speed', value)}
                />
                <Field
                  label="Heading"
                  testId={`helicopter-heading-${slot.slotKey}`}
                  value={values.heading}
                  onChange={(value) => updateDraft(slot.slotKey, 'heading', value)}
                />
                <Field
                  label="Last Update"
                  testId={`helicopter-last-update-${slot.slotKey}`}
                  value={values.last_update}
                  onChange={(value) => updateDraft(slot.slotKey, 'last_update', value)}
                />
              </fieldset>

              <div className="mt-3 flex gap-2">
                <button
                  className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-40"
                  data-testid={`helicopter-save-${slot.slotKey}`}
                  disabled={saveDisabled}
                  onClick={() => void saveSlot(slot.slotKey)}
                  type="button"
                >
                  Save slot
                </button>
                <button
                  className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-40"
                  data-testid={`helicopter-clear-${slot.slotKey}`}
                  disabled={controller === null || helicopter === null || loading || saving}
                  onClick={() => void clearSlot(slot.slotKey)}
                  type="button"
                >
                  Clear
                </button>
              </div>
              {!isCoordinateValue(values.lat, -90, 90) || !isCoordinateValue(values.lon, -180, 180) ? (
                <p className="mt-2 text-xs text-amber-300">
                  Enter a valid latitude/longitude before saving this slot.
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

  function updateDraft(
    slotKey: HelicopterSlotKey,
    field: keyof HelicopterDraftState,
    value: string,
  ): void {
    setEdits((current) => ({
      ...current,
      [slotKey]: {
        ...(current[slotKey] ?? saved[slotKey]),
        [field]: value,
      },
    }))
  }

  /** Retire only the submitted edit. Typing during a write creates a new object. */
  function finishEdit(slotKey: HelicopterSlotKey): void {
    setEdits((current) => {
      if (!current[slotKey] || current[slotKey] !== edits[slotKey]) return current
      const next = { ...current }
      delete next[slotKey]
      return next
    })
  }

  async function saveSlot(slotKey: HelicopterSlotKey): Promise<void> {
    if (controller === null) {
      return
    }

    const helicopter = helicoptersBySlot.get(slotKey) ?? null
    const draft = drafts[slotKey]
    const result = await controller.upsertSlot({
      id: helicopter?.id ?? null,
      slot_key: slotKey,
      call_sign: draft.call_sign.trim(),
      hex_id: normalizeString(draft.hex_id),
      lat: parseNumber(draft.lat),
      lon: parseNumber(draft.lon),
      altitude: parseOptionalNumber(draft.altitude),
      speed: parseOptionalNumber(draft.speed),
      heading: parseOptionalNumber(draft.heading),
      last_update: normalizeString(draft.last_update),
    })
    if (result !== null) finishEdit(slotKey)
  }

  async function clearSlot(slotKey: HelicopterSlotKey): Promise<void> {
    if (controller === null) {
      return
    }

    if (await controller.clearSlot(slotKey)) finishEdit(slotKey)
  }
}

type HelicopterDraftState = {
  readonly call_sign: string
  readonly hex_id: string
  readonly lat: string
  readonly lon: string
  readonly altitude: string
  readonly speed: string
  readonly heading: string
  readonly last_update: string
}

function Field(props: {
  readonly label: string
  readonly testId: string
  readonly value: string
  readonly onChange: (value: string) => void
}) {
  return (
    <label className="grid gap-1 text-[11px] font-medium text-stone-300">
      <span>{props.label}</span>
      <input
        className="w-full min-w-0 rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
        data-testid={props.testId}
        onChange={(event) => props.onChange(event.target.value)}
        value={props.value}
      />
    </label>
  )
}

function createEmptyDraftState(): Record<HelicopterSlotKey, HelicopterDraftState> {
  return {
    slot_1: createEmptySlotDraft(),
    slot_2: createEmptySlotDraft(),
    slot_3: createEmptySlotDraft(),
    slot_4: createEmptySlotDraft(),
  }
}

function createEmptySlotDraft(): HelicopterDraftState {
  return {
    call_sign: '',
    hex_id: '',
    lat: '',
    lon: '',
    altitude: '',
    speed: '',
    heading: '',
    last_update: '',
  }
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

function normalizeString(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function createDraftStateFromHelicopters(
  helicopters: readonly Helicopter[],
): Record<HelicopterSlotKey, HelicopterDraftState> {
  const drafts = createEmptyDraftState()
  for (const helicopter of helicopters) {
    drafts[helicopter.slot_key] = {
      call_sign: helicopter.call_sign,
      hex_id: helicopter.hex_id ?? '',
      lat: String(helicopter.lat),
      lon: String(helicopter.lon),
      altitude: helicopter.altitude === null ? '' : String(helicopter.altitude),
      speed: helicopter.speed === null ? '' : String(helicopter.speed),
      heading: helicopter.heading === null ? '' : String(helicopter.heading),
      last_update: helicopter.last_update,
    }
  }

  return drafts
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
