import { lazy, Suspense, useState } from 'react'

import type { Outing } from '../infrastructure/mission-store/tauri-mission-store'
import {
  type OutingControlsViewModel,
  useOutingControlsViewModel,
} from '../features/outings/use-outing-controls-view-model'
import { LazyScreenBoundary } from './lazy-screen-boundary'

const OutingEditor = lazy(() => import('./outing-editor'))

/** Renders explicit coordinator-owned outing boundaries and truthful fix counts. */
export function OutingControlsSection() {
  const model = useOutingControlsViewModel()
  if (!model.enabled) return null
  return <MissionScopedOutingControls key={model.missionId ?? 'no-mission'} model={model} />
}

/** Owns edit drafts inside one explicit UI mission identity. */
function MissionScopedOutingControls({ model }: { readonly model: OutingControlsViewModel }) {
  const [newLabel, setNewLabel] = useState('')
  const [editing, setEditing] = useState<Outing | null>(null)
  const current = editing && model.outings.find((outing) =>
    outing.id === editing.id && outing.mission_id === editing.mission_id)
  // Both End now and the Finish offer can replace the record while its draft is open.
  const draftCurrent = current && editing && current.label === editing.label
    && current.started_at === editing.started_at && current.ended_at === editing.ended_at

  return (
    <section className="sar-module space-y-3 p-3" data-testid="outing-controls-section">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.12em] text-amber-300">Outings</p>
          <p className="mt-1 text-[11px] text-stone-300">Coordinator-defined operational periods</p>
        </div>
        {model.activeOuting !== null ? (
          <button
            className="sar-action-danger px-3 py-2 text-[11px] font-bold uppercase"
            data-testid="outing-end-btn"
            disabled={!model.canMutate || model.saving}
            onClick={() => void model.endOuting(model.activeOuting?.id ?? '')}
            type="button"
          >
            End now
          </button>
        ) : null}
      </div>

      {model.loading ? (
        <p className="text-xs text-stone-300" role="status">Loading outing lifecycle…</p>
      ) : model.error !== null ? (
        <div className="space-y-2 text-xs text-rose-300" data-testid="outing-list-error" role="alert">
          <p>Outing list unavailable. {model.error}</p>
          <button type="button" className="sar-button px-3 py-2" data-testid="outing-list-retry"
            disabled={model.saving} onClick={() => void model.retry()}>Retry outing list</button>
        </div>
      ) : model.noActiveOutingNotice !== null ? (
        <p className="sar-inline-alert p-2 text-xs text-amber-200" data-testid="outing-no-active-notice" role="status">
          {model.noActiveOutingNotice}
        </p>
      ) : (
        <p className="text-xs font-semibold text-emerald-300" data-testid="active-outing-label">
          Active: {model.activeOuting?.label}
        </p>
      )}

      {model.activeOuting === null && model.canMutate ? (
        <div className="flex gap-2">
          <input
            aria-label="New outing label"
            className="sar-input min-w-0 flex-1 px-3 py-2 text-xs"
            data-testid="outing-label-input"
            onChange={(event) => setNewLabel(event.target.value)}
            placeholder={model.nextDefaultLabel}
            value={newLabel}
          />
          <button
            className="sar-action-primary px-3 py-2 text-[11px] font-bold uppercase"
            data-testid="outing-start-btn"
            disabled={model.saving}
            onClick={() => {
              void model.startOuting(newLabel.trim() || model.nextDefaultLabel).then((started) => {
                if (started) setNewLabel('')
              })
            }}
            type="button"
          >
            Start outing
          </button>
        </div>
      ) : null}

      {model.mutationError !== null ? (
        <p className="border border-rose-400/30 bg-rose-400/10 p-2 text-xs text-rose-300" role="alert" data-testid="outing-mutation-error">
          Change unconfirmed. Check saved times before retrying. {model.mutationError}
          {!model.loading && !model.saving && model.error === null ? (
            <button type="button" className="sar-button mt-2 block px-3 py-2" onClick={model.acknowledge}>Times checked</button>
          ) : null}
        </p>
      ) : null}

      {model.summaryError !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200" role="status" data-testid="outing-summary-error">
          Fix counts unavailable.
          <button type="button" className="sar-button px-3 py-2" data-testid="outing-summary-retry"
            disabled={model.saving} onClick={() => void model.retry()}>Retry counts</button>
        </div>
      ) : null}

      <div className="space-y-2" data-testid="outing-fix-summary" hidden={model.error !== null}>
        {model.outings.map((outing) => (
          <div className="sar-readout p-2" data-testid={`outing-row-${outing.id}`} key={outing.id}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-stone-100">{outing.label}</p>
                <p className="mt-1 text-[10px] text-stone-300">
                  {formatLocal(outing.started_at)} — {outing.ended_at === null ? 'Open' : formatLocal(outing.ended_at)}
                </p>
                <p className="mt-1 font-mono text-[11px] text-sky-200">
                  Accepted fixes: {formatCount(model.fixCountFor(outing.id), model.summaryError)}
                </p>
              </div>
              {model.canMutate ? (
                <button
                  className="sar-button px-2 py-1 text-[10px] uppercase"
                  data-testid={`outing-edit-${outing.id}`}
                  disabled={model.saving || Boolean(draftCurrent && editing?.id === outing.id)}
                  onClick={() => setEditing(outing)}
                  type="button"
                >
                  Edit
                </button>
              ) : null}
            </div>
          </div>
        ))}
        <div className="border border-amber-400/30 bg-amber-400/10 p-2" data-testid="outing-unassigned-row">
          <p className="text-xs font-bold text-amber-200">Unassigned</p>
          <p className="mt-1 text-[10px] text-stone-300">Accepted fixes outside every explicit outing window</p>
          <p className="mt-1 font-mono text-[11px] text-amber-100">Accepted fixes: {formatCount(model.unassignedFixCount, model.summaryError)}</p>
        </div>
      </div>

      {current && !draftCurrent && !model.saving ? (
        <p className="text-xs text-amber-200" role="status">
          This outing changed. The previous draft was not saved. Select Edit to check the latest times.
        </p>
      ) : null}
      {editing && draftCurrent ? (
        <LazyScreenBoundary screen="Outing editor" key={editing.id}>
          <Suspense fallback={<p role="status">Opening outing editor…</p>}>
            <OutingEditor outing={editing} model={model} close={() => setEditing(null)} />
          </Suspense>
        </LazyScreenBoundary>
      ) : null}
    </section>
  )
}

/** Offers, but never forces, closing an explicit outing before mission finish. */
export function OpenOutingFinishOffer() {
  const model = useOutingControlsViewModel()
  const [attempted, setAttempted] = useState<string>()
  if (!model.enabled) return null
  if (model.error !== null) {
    return <p role="alert" className="text-xs text-rose-300">Outing list unavailable. Cancel and retry in Outings.</p>
  }
  if (model.activeOuting === null) return null
  return (
    <div className="mt-3 border border-amber-400/30 bg-amber-400/10 p-3" data-testid="outing-finish-offer">
      <p className="text-xs text-amber-100">
        {model.activeOuting.label} is still open. Finishing the mission won’t invent an end time.
      </p>
      <button className="sar-button mt-2 px-3 py-2 text-[11px] font-bold uppercase" disabled={!model.canMutate || model.saving}
        onClick={() => {
          if (!model.activeOuting) return
          setAttempted(model.activeOuting.id)
          void model.endOuting(model.activeOuting.id)
        }} type="button">
        End outing now
      </button>
      {attempted === model.activeOuting.id && model.mutationError !== null ? (
        <p role="alert" className="text-xs text-rose-300">{model.mutationError}</p>
      ) : null}
    </div>
  )
}

function formatCount(count: number | null, error: string | null): string {
  if (error !== null) return 'Unavailable'
  return count === null ? 'Loading…' : count.toLocaleString()
}

function formatLocal(timestamp: string): string {
  return new Date(timestamp).toLocaleString('en-IE', { timeZone: 'Europe/Dublin', timeZoneName: 'shortOffset' })
}
