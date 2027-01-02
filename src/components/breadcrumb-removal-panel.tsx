import { useEffect, useState } from 'react'

import type { BreadcrumbSelectionInput, BreadcrumbSelectionMode } from '../../shared/breadcrumb-selection.mjs'
import type { BreadcrumbRemovalController, BreadcrumbRemovalRuntimeState } from '../features/breadcrumb-removals/breadcrumb-removal-controller'
import { parseDublinDateTimeLocal } from '../features/mission-review/dublin-local-time'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'
import type { BreadcrumbRemoval } from '../infrastructure/mission-store/tauri-mission-store'

type Choice = { readonly id: string; readonly label: string }

export type BreadcrumbRemovalPanelProps = {
  readonly state: BreadcrumbRemovalRuntimeState
  readonly controller: BreadcrumbRemovalController
  readonly areas: readonly Choice[]
  readonly people: readonly Choice[]
  /** False where the map cannot take clicks, such as the fallback map or Mission Review. */
  readonly canPick: boolean
  /** Where the preview can be seen. */
  readonly previewPlace: 'map' | 'sketch'
  /** Called as the form opens, so its areas and people can be read again. */
  readonly onOpen?: () => void
  readonly children?: React.ReactNode
}

const MODES: readonly { readonly mode: BreadcrumbSelectionMode; readonly label: string }[] = [
  { mode: 'outside_areas', label: 'Outside chosen search areas' },
  { mode: 'inside_areas', label: 'Inside chosen search areas' },
  { mode: 'inside_shape', label: 'Inside a shape I draw' },
  { mode: 'points', label: 'Ones I click on the map' },
]
const buttonClass = 'sar-button px-3 py-1.5 text-xs font-bold disabled:opacity-50'

/** Choose, preview, remove and put back tracker breadcrumbs. The stored positions never change. */
export function BreadcrumbRemovalPanel(props: BreadcrumbRemovalPanelProps) {
  const { state, controller } = props
  const [open, setOpen] = useState(false)
  const expanded = open || state.preview !== null || state.picking
  const active = state.record?.removals.filter(removal => removal.restoredAt === null) ?? []
  // Without the panel nothing says that map clicks are still being taken.
  useEffect(() => () => controller.setPicking(false), [controller])
  return (
    <section className="mb-4 rounded border border-stone-600 p-3 text-xs" data-testid="breadcrumb-removals">
      <div className="flex items-center justify-between gap-2">
        <strong>Removed breadcrumbs</strong>
        <button className={buttonClass} type="button" aria-expanded={expanded} data-testid="breadcrumb-removals-toggle"
          disabled={state.working === 'save'} onClick={() => {
            setOpen(!expanded)
            if (!expanded) props.onOpen?.()
            else { controller.setPicking(false); controller.cancelPreview() }
          }}>{expanded ? 'Close' : 'Remove or put back'}</button>
      </div>
      <p className="mt-1" role="status" data-testid="breadcrumb-removals-count">{describeCount(state)}</p>
      {state.readError !== null && (
        <div className="sar-inline-alert mt-2 p-2" role="alert" data-testid="breadcrumb-removals-read-error">
          <p>The list of removed breadcrumbs could not be read{props.previewPlace === 'map' ? ', so live trail lines are hidden. Current positions are still shown' : ''}. {state.readError}</p>
          <button className={`${buttonClass} mt-1`} type="button" disabled={state.loading} onClick={() => void controller.retry()}>Retry</button>
        </div>
      )}
      {(state.record?.unreadableCount ?? 0) > 0 && (
        <p className="sar-inline-alert mt-2 p-2" role="alert" data-testid="breadcrumb-removals-unreadable">
          A saved removal is damaged. Its breadcrumbs are back on the map. Put it back below, then remove them again if needed.
        </p>
      )}
      {state.problem !== null && (
        <div className="sar-inline-alert mt-2 p-2" role="alert" data-testid="breadcrumb-removals-problem">
          <p>{state.problem}</p>
          <button className={`${buttonClass} mt-1`} type="button" onClick={controller.dismissProblem}>Dismiss</button>
        </div>
      )}
      {(state.record?.hiddenCount ?? 0) > 0 && props.previewPlace === 'map' && (
        <label className="mt-2 flex items-center gap-2">
          <input type="checkbox" checked={state.showRemoved} onChange={event => controller.setShowRemoved(event.target.checked)} />
          Show removed breadcrumbs in grey
        </label>
      )}
      {expanded && <>
        <RemovalForm {...props} />
        {active.length > 0 && <h4 className="mt-3 font-bold">Removed from the map</h4>}
        <ul className="mt-1 space-y-2">
          {active.map(removal => <RemovalRow key={removal.id} removal={removal} busy={state.working !== null}
            onRestore={() => void controller.restore(removal.id)} />)}
        </ul>
      </>}
    </section>
  )
}

/** Never calls an unread or outdated list current. */
function describeCount({ record, loading, readError }: BreadcrumbRemovalRuntimeState): string {
  if (record === null) return loading ? 'Checking for removed breadcrumbs…' : 'Removed breadcrumbs are not known.'
  if (readError !== null) return `Removed breadcrumbs are not known. The last list read had ${record.hiddenCount === 0 ? 'none' : record.hiddenCount.toLocaleString('en-IE')}.`
  if (record.hiddenCount === 0) return 'No breadcrumbs have been removed from the map.'
  return `${breadcrumbs(record.hiddenCount)} removed from the map. A gap does not mean nobody went there.`
}

/** The choice, its preview and the reason. */
function RemovalForm(props: BreadcrumbRemovalPanelProps) {
  const { state, controller, areas, people, canPick } = props
  const { draft, preview } = state
  const byArea = draft.mode === 'outside_areas' || draft.mode === 'inside_areas'
  const saving = state.working === 'save'
  const missingAreas = missingFrom(draft.areaIds, areas)
  const missingPeople = missingFrom(draft.deviceIds ?? [], people)
  return (
    <fieldset className="mt-3 border-t border-stone-700 pt-2" disabled={saving}>
      <legend className="sr-only">Choose breadcrumbs to remove</legend>
      <p className="text-stone-300">This changes the map only. Every position stays in the mission record, current positions do not move, and new breadcrumbs still appear.</p>
      <div className="mt-2 space-y-1" role="radiogroup" aria-label="Which breadcrumbs">
        {MODES.map(({ mode, label }) => {
          const needsClicks = mode === 'inside_shape' || mode === 'points'
          return <label key={mode} className="flex items-center gap-2">
            <input type="radio" name="breadcrumb-removal-mode" checked={draft.mode === mode} disabled={needsClicks && !canPick}
              onChange={() => {
                controller.setDraft({ mode, spots: [] })
                controller.setPicking(needsClicks)
              }} />
            {label}{needsClicks && !canPick ? ' (needs the main map)' : ''}
          </label>
        })}
      </div>
      {byArea && missingAreas.length > 0 && <div className="mt-2 text-amber-200" role="group" aria-label="Areas no longer on the map">
        {missingAreas.map(id => <label key={id} className="flex items-center gap-2 py-0.5">
          <input type="checkbox" checked onChange={() => controller.setDraft({ areaIds: toggle(draft.areaIds, id, false) })} />
          A chosen area that is no longer on the map. Untick it.</label>)}
      </div>}
      {byArea && (areas.length === 0
        ? <p className="mt-2 text-amber-200">There are no search areas on the map. Draw one first, or choose another way.</p>
        : <div className="mt-2 max-h-40 overflow-auto" role="group" aria-label="Search areas">
          {areas.map(area => <label key={area.id} className="flex items-center gap-2 break-all py-0.5">
            <input type="checkbox" checked={draft.areaIds.includes(area.id)}
              onChange={event => controller.setDraft({ areaIds: toggle(draft.areaIds, area.id, event.target.checked) })} />{area.label}
          </label>)}
        </div>)}
      {!byArea && <PickedSpots {...props} />}
      <details className="mt-2">
        <summary>{draft.deviceIds === null ? 'Everybody' : `${draft.deviceIds.length} chosen`}</summary>
        <label className="mt-1 flex items-center gap-2"><input type="checkbox" checked={draft.deviceIds === null}
          onChange={event => controller.setDraft({ deviceIds: event.target.checked ? null : [] })} />Everybody</label>
        {draft.deviceIds !== null && <div className="max-h-40 overflow-auto" role="group" aria-label="People">
          {people.map(person => <label key={person.id} className="flex items-center gap-2 break-all py-0.5">
            <input type="checkbox" checked={draft.deviceIds?.includes(person.id) ?? false}
              onChange={event => controller.setDraft({ deviceIds: toggle(draft.deviceIds ?? [], person.id, event.target.checked) })} />{person.label}
          </label>)}
          {missingPeople.map(id => <label key={id} className="flex items-center gap-2 break-all py-0.5 text-amber-200">
            <input type="checkbox" checked onChange={() => controller.setDraft({ deviceIds: toggle(draft.deviceIds ?? [], id, false) })} />{id} (no longer listed)
          </label>)}
        </div>}
      </details>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label>From (Irish time, optional)<input className="sar-input mt-1 w-full px-2 py-1" type="datetime-local" step="1" name="breadcrumb-removal-from"
          value={draft.from} onChange={event => controller.setDraft({ from: event.target.value })} /></label>
        <label>Before (Irish time, optional)<input className="sar-input mt-1 w-full px-2 py-1" type="datetime-local" step="1" name="breadcrumb-removal-to"
          value={draft.to} onChange={event => controller.setDraft({ to: event.target.value })} /></label>
      </div>
      <button className={`${buttonClass} mt-3`} type="button" data-testid="breadcrumb-removal-preview" disabled={state.working !== null}
        onClick={event => {
          const selection = readSelection(state, event.currentTarget.closest('fieldset'), byArea ? missingAreas : [], missingPeople)
          if (typeof selection === 'string') controller.refuse(selection)
          else void controller.preview(selection)
        }}>{state.working === 'preview' ? 'Finding breadcrumbs…' : 'Preview'}</button>
      {preview !== null && <PreviewSummary {...props} />}
    </fieldset>
  )
}

/** Corners of a drawn shape, or the breadcrumbs clicked so far. */
function PickedSpots({ state, controller }: BreadcrumbRemovalPanelProps) {
  const { mode, spots } = state.draft
  const shape = mode === 'inside_shape'
  return <div className="mt-2" data-testid="breadcrumb-removal-spots">
    <p>{shape ? `Click the corners of the shape on the map. ${spots.length} ${spots.length === 1 ? 'corner' : 'corners'} so far, at least 3 needed.`
      : `Click each breadcrumb on the map. ${spots.length} clicked so far.`}</p>
    <div className="mt-1 flex flex-wrap gap-2">
      <button className={buttonClass} type="button" aria-pressed={state.picking} onClick={() => controller.setPicking(!state.picking)}>
        {state.picking ? 'Stop clicking' : 'Click on the map'}</button>
      <button className={buttonClass} type="button" disabled={spots.length === 0}
        onClick={() => controller.setDraft({ spots: spots.slice(0, -1) })}>Undo last click</button>
    </div>
  </div>
}

/** What would go, and everything worth a second thought before it does. */
function PreviewSummary({ state, controller, people, previewPlace, children }: BreadcrumbRemovalPanelProps) {
  const { preview, draft } = state
  if (preview === null) return null
  const name = (id: string) => people.find(person => person.id === id)?.label ?? id
  const newest = preview.devices.filter(device => device.includesNewest)
  return (
    <div className="mt-3 border-l-4 border-l-rose-400 bg-rose-400/10 p-2" data-testid="breadcrumb-removal-summary">
      {preview.positionCount === 0 ? <p role="status">No breadcrumbs match.{preview.alreadyRemovedCount > 0
        ? ` ${breadcrumbs(preview.alreadyRemovedCount)} there had already been removed.` : ' Check the choice above, or click closer to a breadcrumb.'}</p> : <>
        <p role="status"><strong>{breadcrumbs(preview.positionCount)}</strong> from {preview.devices.length} {preview.devices.length === 1 ? 'person' : 'people'} would
          be removed. {previewPlace === 'map' ? 'They are red on the map.' : 'They are red below.'} Nothing has changed yet.</p>
        <p className="mt-1">{formatOperatorLocalTimestamp(preview.from)} to {formatOperatorLocalTimestamp(preview.to)}</p>
        <ul className="mt-1 max-h-32 list-disc overflow-auto pl-4">
          {preview.devices.map(device => <li key={device.deviceId} className="break-all">{name(device.deviceId)}: {device.count.toLocaleString('en-IE')}</li>)}
        </ul>
        {draft.mode === 'points' && preview.devices.length > 1 && <p className="mt-1 text-amber-200">Everyone with a breadcrumb on exactly the same spot is included. Choose one person above to leave the others.</p>}
        {preview.alreadyRemovedCount > 0 && <p className="mt-1">{breadcrumbs(preview.alreadyRemovedCount)} in this choice had already been removed.</p>}
        {newest.length > 0 && <p className="mt-1 text-amber-200">This includes the latest breadcrumb for {newest.slice(0, 3).map(device => name(device.deviceId)).join(', ')}
          {newest.length > 3 ? ` and ${newest.length - 3} more` : ''}. Current positions stay on the map.</p>}
        {preview.searchPassCount > 0 && <p className="mt-1 text-amber-200">{preview.searchPassCount} recorded search {preview.searchPassCount === 1 ? 'pass uses' : 'passes use'} these
          positions as evidence. Those records will not change.</p>}
        {children}
        <label className="mt-2 block">Reason (required)
          <textarea className="sar-input mt-1 w-full px-2 py-1" rows={2} maxLength={1_300} data-testid="breadcrumb-removal-reason"
            value={draft.reason} onChange={event => controller.setDraft({ reason: event.target.value })} /></label>
        <button className={`${buttonClass} mt-2`} type="button" data-testid="breadcrumb-removal-confirm"
          disabled={draft.reason.trim() === '' || state.working !== null} onClick={() => void controller.confirm()}>
          {state.working === 'save' ? 'Saving…' : `Remove ${breadcrumbs(preview.positionCount)}`}</button>
      </>}
      <button className={`${buttonClass} ml-2 mt-2`} type="button" onClick={controller.cancelPreview}>Cancel</button>
    </div>
  )
}

/** One removal that is in force, with its way back. */
function RemovalRow({ removal, busy, onRestore }: { readonly removal: BreadcrumbRemoval; readonly busy: boolean; readonly onRestore: () => void }) {
  return <li className="rounded border border-stone-700 p-2" data-testid="breadcrumb-removal-row">
    <p><strong>{breadcrumbs(removal.positionCount)}</strong>{removal.readable ? '' : ' (damaged record, shown on the map)'} · {formatOperatorLocalTimestamp(removal.removedAt)}</p>
    <p className="break-words">{MODES.find(({ mode }) => mode === removal.mode)?.label ?? 'Chosen breadcrumbs'}{removal.areaNames.length > 0 ? `: ${removal.areaNames.join(', ')}` : ''}</p>
    <p className="whitespace-pre-wrap break-words text-stone-300">{removal.reason}</p>
    <button className={`${buttonClass} mt-1`} type="button" disabled={busy} onClick={onRestore}>Put back on the map</button>
  </li>
}

/** Turns the form into a request, or says what is missing. */
function readSelection({ missionId, draft }: BreadcrumbRemovalRuntimeState, form: HTMLFieldSetElement | null,
  missingAreas: readonly string[], missingPeople: readonly string[]): BreadcrumbSelectionInput | string {
  if (missionId === null) return 'Open a mission first.'
  // Leaving one out quietly could remove more breadcrumbs than the operator chose.
  if (missingAreas.length > 0) return 'A chosen search area is no longer on the map. Untick it, check the areas, then preview again.'
  if (missingPeople.length > 0) return 'A chosen person is no longer listed. Untick them, then preview again.'
  const times: { from: string | null; to: string | null } = { from: null, to: null }
  for (const [field, label] of [['from', 'From'], ['to', 'Before']] as const) {
    // A half-typed time reads as blank, so ask the field itself.
    const input = form?.querySelector<HTMLInputElement>(`input[name="breadcrumb-removal-${field}"]`)
    if (input?.validity.badInput) return `Finish entering the ${label} time, or clear it.`
    if (draft[field] === '') continue
    try { times[field] = parseDublinDateTimeLocal(draft[field]) } catch (error) {
      return `${label} time: ${error instanceof Error ? error.message : 'not a valid time.'}`
    }
  }
  if (times.from !== null && times.to !== null && times.from >= times.to) return 'The From time must be earlier than the Before time.'
  if (draft.deviceIds?.length === 0) return 'Choose at least one person, or tick Everybody.'
  const common = { missionId, mode: draft.mode, deviceIds: draft.deviceIds, ...times }
  if (draft.mode === 'points') {
    return draft.spots.length === 0 ? 'Click at least one breadcrumb on the map.' : { ...common, points: draft.spots }
  }
  if (draft.mode === 'inside_shape') {
    return draft.spots.length < 3 ? 'Click at least 3 corners on the map.' : { ...common, shape: draft.spots.map(({ lon, lat }) => [lon, lat] as const) }
  }
  return draft.areaIds.length === 0 ? 'Choose at least one search area.' : { ...common, areaIds: draft.areaIds }
}

/** Chosen ids that are not in the current list. */
function missingFrom(chosen: readonly string[], choices: readonly Choice[]): readonly string[] {
  const known = new Set(choices.map(choice => choice.id))
  return chosen.filter(id => !known.has(id))
}

/** Adds or removes one id without disturbing the order of the rest. */
function toggle(ids: readonly string[], id: string, on: boolean): readonly string[] {
  return on ? [...ids.filter(other => other !== id), id] : ids.filter(other => other !== id)
}

/** A count in plain words. */
function breadcrumbs(count: number): string {
  return `${count.toLocaleString('en-IE')} ${count === 1 ? 'breadcrumb' : 'breadcrumbs'}`
}
