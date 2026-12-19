import { useState } from 'react'

import {
  formatDublinDateTimeLocal,
  getDublinLocalTimeChoices,
  parseDublinDateTimeLocal,
  type DublinLocalTimeChoice,
} from '../features/mission-review/dublin-local-time'
import type { OutingControlsViewModel } from '../features/outings/use-outing-controls-view-model'
import type { Outing } from '../infrastructure/mission-store/tauri-mission-store'

type Boundary = {
  readonly local: string
  readonly offset?: DublinLocalTimeChoice['offsetMinutes']
  readonly recorded?: string
}

/** Retain the recorded occurrence when Dublin clocks go back. */
function initialTime(iso: string | null): Boundary {
  if (iso === null) return { local: '' }
  const local = formatDublinDateTimeLocal(iso)
  const choice = getDublinLocalTimeChoices(local).find(item => Date.parse(item.iso) === Date.parse(iso))
  return choice ? { local, offset: choice.offsetMinutes, recorded: iso } : { local, recorded: iso }
}

/** Resolve only valid instants. A blank end is an explicit open window. */
function resolveTime(time: Boundary): string {
  if (time.recorded !== undefined) return time.recorded
  if (time.offset === undefined && time.local && getDublinLocalTimeChoices(time.local).length > 1) {
    throw new Error('This time occurs twice. Choose the first or second occurrence.')
  }
  return parseDublinDateTimeLocal(time.local, time.offset)
}

/** Keep incomplete dates editable. Save still checks the full value before writing. */
function isRepeated(local: string): boolean {
  try {
    return local !== '' && getDublinLocalTimeChoices(local).length > 1
  } catch {
    return false
  }
}

/** A local time change clears any earlier choice of occurrence. */
function TimeField({ field, time, change }: {
  readonly field: 'start' | 'end'
  readonly time: Boundary
  readonly change: (time: Boundary) => void
}) {
  const name = field === 'start' ? 'Start' : 'End'
  const testId = `outing-edit-${field}`
  return (
    <div>
      <label className="block text-[11px] text-stone-300">
        {name} (Europe/Dublin{field === 'end' ? ', blank means open' : ''})
        <input
          className="sar-input mt-1 w-full px-2 py-1" data-testid={testId}
          onChange={event => change({ local: event.target.value })}
          step="0.001" type="datetime-local" value={time.local}
        />
      </label>
      {isRepeated(time.local) ? (
        <label className="mt-1 block text-[11px] text-amber-200">
          {name} time occurs twice
          <select
            className="sar-input mt-1 w-full px-2 py-1" data-testid={`${testId}-offset`}
            value={time.offset ?? ''}
            onChange={event => change({
              local: time.local,
              ...(event.target.value === '' ? {} : { offset: event.target.value === '60' ? 60 : 0 }),
            })}
          >
            <option value="">Choose occurrence</option>
            <option value="60">First occurrence (UTC+01)</option>
            <option value="0">Second occurrence (UTC+00)</option>
          </select>
        </label>
      ) : null}
    </div>
  )
}

/** Keep the original draft separate from refreshed rows and send only deliberate changes. */
export default function OutingEditor({ outing, model, close }: {
  readonly outing: Outing
  readonly model: OutingControlsViewModel
  readonly close: () => void
}) {
  const [label, setLabel] = useState(outing.label)
  const [start, setStart] = useState(() => initialTime(outing.started_at))
  const [end, setEnd] = useState(() => initialTime(outing.ended_at))
  const [error, setError] = useState<string | null>(null)

  /** One Save uses at most one store operation, even for a combined correction. */
  async function save(): Promise<void> {
    setError(null)
    try {
      const name = label.trim()
      if (!name) throw new Error('Enter an outing label.')
      const started = resolveTime(start)
      const ended = end.local === '' ? null : resolveTime(end)
      const rename = name !== outing.label
      const changedStart = started !== outing.started_at
      const changedEnd = ended !== outing.ended_at
      const saved = changedStart || changedEnd
        ? await model.editBoundaries(outing.id, {
          ...(changedStart ? { started_at: started } : {}),
          ...(changedEnd ? { ended_at: ended } : {}),
          ...(rename ? { label: name } : {}),
        })
        : !rename || await model.renameOuting(outing.id, name)
      if (saved) close()
      else setError('Check the outing and try saving again.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  return (
    <form className="space-y-3 border border-sky-500/30 bg-sky-950/30 p-3"
      onSubmit={event => { event.preventDefault(); void save() }} data-testid="outing-edit-panel">
      <fieldset className="min-w-0 space-y-3" disabled={model.saving || !model.canMutate}>
        <label className="block text-[11px] text-stone-300">
          Label
          <input className="sar-input mt-1 w-full px-2 py-1" data-testid="outing-edit-label"
            onChange={event => setLabel(event.target.value)} value={label} />
        </label>
        <TimeField field="start" time={start} change={setStart} />
        <TimeField field="end" time={end} change={setEnd} />
      </fieldset>
      {error && <p className="text-xs text-rose-300" role="alert">Could not save outing. {error}</p>}
      <div className="flex gap-2">
        <button className="sar-action-primary flex-1 px-2 py-2 text-[11px] font-bold uppercase"
          disabled={model.saving || !model.canMutate} data-testid="outing-edit-save" type="submit">Save audited correction</button>
        <button className="sar-button flex-1 px-2 py-2 text-[11px]" disabled={model.saving}
          onClick={close} type="button">Cancel</button>
      </div>
    </form>
  )
}
