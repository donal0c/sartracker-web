import { lazy, Suspense, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react'
import { useOutingStore } from '../features/outings/outing-store'
import { useMissionStore } from '../features/mission/mission-store'
import { LazyScreenBoundary } from './lazy-screen-boundary'

import { isMarkerDialogDirty, useMarkerStore, type MarkerDialogState } from '../features/markers/marker-store'
import type { MarkerRuntimeController } from '../features/markers/start-marker-runtime'
import {
  appendTreatmentUpdate,
  getCasualtyValidationErrors,
  getMarkerTextLimitErrors,
  getTreatmentLogByteLength,
  MAX_CASUALTY_TREATMENT_LOG_BYTES,
  type CasualtyRequiredField,
} from '../features/markers/marker-draft'
import {
  CASUALTY_CONDITIONS,
  CLUE_TYPES,
  CONFIDENCE_LEVELS,
  EVACUATION_PRIORITIES,
  HAZARD_SEVERITIES,
  HAZARD_TYPES,
  SUBJECT_CATEGORIES,
} from '../features/markers/marker-definitions'
import type { MarkerType } from '../infrastructure/mission-store/tauri-mission-store'
import { DialogOverlay } from './dialog-overlay'

const MARKER_DIALOG_TITLE_ID = 'marker-dialog-title'
const DayFields = lazy(() => import('./day-fields'))

const MARKER_TYPE_OPTIONS: readonly { value: MarkerType; label: string }[] = [
  { value: 'ipp_lkp', label: 'IPP/LKP' },
  { value: 'clue', label: 'Clue' },
  { value: 'hazard', label: 'Hazard' },
  { value: 'casualty', label: 'Casualty' },
]

/**
 * Renders the modal marker form used for create/edit flows.
 */
export function MarkerDialog() {
  const dialog = useMarkerStore((state) => state.dialog)
  const controller = useMarkerStore((state) => state.controller)
  if (dialog === null || controller === null) return null

  return <MarkerDialogBody controller={controller} dialog={dialog} key={dialog.sessionId} />
}

/** Keeps transient form messages and confirmations inside one opened draft session. */
function MarkerDialogBody({ dialog, controller }: {
  readonly dialog: MarkerDialogState
  readonly controller: MarkerRuntimeController
}) {
  const saving = useMarkerStore((state) => state.saving)
  const runtimeError = useMarkerStore((state) => state.error)
  const treatmentUpdate = dialog.pendingTreatmentUpdate
  const [treatmentAppendError, setTreatmentAppendError] = useState<string | null>(null)
  const [deleteConfirmForId, setDeleteConfirmForId] = useState<string | null>(null)
  const [discardConfirmationVisible, setDiscardConfirmationVisible] = useState(false)
  const [attachmentFeedback, setAttachmentFeedback] = useState<
    { kind: 'opening' | 'sent' } | { kind: 'error'; message: string } | null
  >(null)
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const attachmentRequest = useRef(0)
  const currentDraftId = dialog.draft.id
  const deleteConfirmationVisible = deleteConfirmForId !== null && deleteConfirmForId === currentDraftId
  const showDeleteConfirmation = () => setDeleteConfirmForId(currentDraftId)
  const hideDeleteConfirmation = () => setDeleteConfirmForId(null)

  useLayoutEffect(() => {
    if (discardConfirmationVisible) keepEditingRef.current?.focus()
  }, [discardConfirmationVisible])

  /** Requires an explicit discard whenever the draft or pending treatment text changed. */
  const closeDialog = (): void => {
    if (saving) return
    if (isMarkerDialogDirty(dialog)) {
      setDiscardConfirmationVisible(true)
    } else {
      controller.closeDialog()
    }
  }
  /** Returns keyboard focus to the form after cancelling discard confirmation. */
  const keepEditing = (): void => {
    setDiscardConfirmationVisible(false)
    closeButtonRef.current?.focus()
  }
  const draft = dialog.draft
  const [dayReady, setDayReady] = useState(false)
  const mission = useMissionStore(s => s.currentMission?.id ?? s.governanceMission?.id)
  const named = useOutingStore(s => s.activeMissionId === mission && !!s.trailOutings?.length)
  const showDay = draft.type === 'clue' && (named || draft.receivedDay != null)
  const openSavedAttachment = controller.openSavedAttachment
  const canOpenAttachment = openSavedAttachment !== undefined && dialog.mode === 'edit'
    && draft.attachmentPath !== null && draft.attachmentPath === dialog.baselineDraft.attachmentPath

  /** Shows the desktop acknowledgement or error inside this marker dialog. */
  async function handleOpenAttachment(): Promise<void> {
    if (!canOpenAttachment || openSavedAttachment === undefined) return
    const request = ++attachmentRequest.current
    setAttachmentFeedback({ kind: 'opening' })
    try {
      await openSavedAttachment()
      if (attachmentRequest.current === request) setAttachmentFeedback({ kind: 'sent' })
    } catch (error) {
      if (attachmentRequest.current !== request) return
      setAttachmentFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The saved attachment could not be opened.',
      })
    }
  }

  /** Invalidates feedback for an open started before the operator changed the attachment. */
  function resetAttachmentFeedback(): void {
    attachmentRequest.current += 1
    setAttachmentFeedback(null)
  }

  const casualtyErrors = getCasualtyValidationErrors(draft)
  const tooLong = getMarkerTextLimitErrors(draft)
  const hasCasualtyErrors = casualtyErrors.length > 0
  const isMissingField = (field: CasualtyRequiredField): boolean => casualtyErrors.includes(field)
  const treatmentLogBytes = getTreatmentLogByteLength(draft.treatment)
  // A log hidden by another marker type is not saved, so it must not block Save unseen.
  const treatmentLogSizeError = draft.type === 'casualty' && treatmentLogBytes > MAX_CASUALTY_TREATMENT_LOG_BYTES
    ? `Treatment log must be ${MAX_CASUALTY_TREATMENT_LOG_BYTES.toLocaleString('en-IE')} UTF-8 bytes or fewer. Earlier saved entries remain preserved; shorten only the newest unsaved update.`
    : null
  const treatmentLogError = treatmentLogSizeError ?? treatmentAppendError

  return (
    <DialogOverlay
      labelledBy={MARKER_DIALOG_TITLE_ID}
      onClose={closeDialog}
      onEscape={() => {
        if (discardConfirmationVisible) keepEditing()
        else closeDialog()
      }}
      open={dialog !== null}
      panelClassName="max-h-[calc(100vh-1.5rem)] w-full max-w-2xl overflow-y-auto rounded-3xl border border-stone-700 bg-stone-900 p-5 shadow-2xl shadow-black/40"
      testId="marker-dialog"
    >
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs uppercase tracking-[0.3em] text-amber-300">
            {dialog.mode === 'create' ? 'New Marker' : 'Edit Marker'}
          </p>
          <h2 className="mt-2 text-xl font-semibold text-stone-50" id={MARKER_DIALOG_TITLE_ID}>Marker Details</h2>
        </div>
        <button
          className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-2 text-sm text-stone-200 disabled:opacity-50"
          data-testid="marker-close-btn"
          disabled={saving}
          onClick={closeDialog}
          ref={closeButtonRef}
          type="button"
        >
          Close
        </button>
      </div>

      <div className="mt-5 space-y-4">
        <section>
          <p className="text-xs uppercase tracking-[0.2em] text-stone-300">Marker Type</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-4">
            {MARKER_TYPE_OPTIONS.map((option) => (
              <label
                className={`rounded-xl border px-3 py-2 text-sm ${
                  draft.type === option.value
                    ? 'border-amber-300 bg-amber-300/10 text-amber-100'
                    : 'border-stone-700 bg-stone-950 text-stone-200'
                }`}
                key={option.value}
              >
                <input
                  checked={draft.type === option.value}
                  className="sr-only"
                  data-testid={`marker-type-${option.value}`}
                  disabled={saving}
                  name="marker-type"
                  onChange={() => controller.changeDraftType(option.value)}
                  type="radio"
                  value={option.value}
                />
                {option.label}
              </label>
            ))}
          </div>
        </section>

          <section className="grid gap-4 md:grid-cols-2">
            <ReadOnlyField label="WGS84" value={draft.coordinates.wgs84Display} />
            <ReadOnlyField
              label="ITM"
              value={`${draft.coordinates.irishGridE}, ${draft.coordinates.irishGridN}`}
            />
            <ReadOnlyField
              label="TM65 Grid Ref"
              testId="marker-tm65-readout"
              value={draft.coordinates.tm65GridRef}
            />
          </section>

          <section className="grid gap-4 md:grid-cols-2">
            <Field
              label="Name"
              maxLength={120}
              disabled={saving}
              error={isMissingField('name') ? 'Required' : tooLong.name ?? undefined}
              onChange={(value) => controller.updateDraft({ name: value })}
              testId="marker-name-input"
              value={draft.name}
            />
            <Field
              label="Description"
              maxLength={2_000}
              disabled={saving}
              error={tooLong.description ?? undefined}
              onChange={(value) => controller.updateDraft({ description: value })}
              testId="marker-description-input"
              value={draft.description}
            />
            <Field
              inputMode="numeric"
              label={draft.type === 'casualty' ? 'Star and Label Size' : 'Map Label Size'}
              max={28}
              min={8}
              type="number"
              disabled={saving}
              onChange={(value) => controller.updateDraft({ labelSize: value })}
              testId="marker-label-size-input"
              value={draft.labelSize}
            />
          </section>

          <section className="grid gap-4 md:grid-cols-2">
            <Field
              label="Updated By"
              maxLength={120}
              disabled={saving}
              error={tooLong.updatedBy ?? undefined}
              onChange={(value) => controller.updateDraft({ updatedBy: value })}
              testId="marker-updated-by-input"
              value={draft.updatedBy}
            />
            <Field
              label="Coordinator IDs"
              maxLength={2_000}
              disabled={saving}
              error={tooLong.coordinatorIds ?? undefined}
              onChange={(value) => controller.updateDraft({ coordinatorIds: value })}
              testId="marker-coordinator-ids-input"
              value={draft.coordinatorIds}
            />
          </section>

          {draft.type === 'ipp_lkp' ? (
            <SelectField
              label="Subject Category"
              disabled={saving}
              onChange={(value) => controller.updateDraft({ subjectCategory: value })}
              options={SUBJECT_CATEGORIES}
              testId="marker-subject-category-input"
              value={draft.subjectCategory}
            />
          ) : null}

          {draft.type === 'clue' ? (
            <div className="grid gap-4 md:grid-cols-2">
              {showDay && <div className="col-span-full min-h-24">
                <LazyScreenBoundary screen="Day received">
                  <Suspense fallback={<p role="status">Loading day choices…</p>}>
                    <DayFields type="clue" id={draft.id} value={draft.receivedDay} entered={draft.enteredAt}
                      disabled={saving} onReady={setDayReady} change={receivedDay => controller.updateDraft({ receivedDay })} />
                  </Suspense>
                </LazyScreenBoundary>
              </div>}
              <SelectField
                label="Clue Type"
                disabled={saving}
                onChange={(value) => controller.updateDraft({ clueType: value })}
                options={CLUE_TYPES}
                testId="marker-clue-type-input"
                value={draft.clueType}
              />
              <SelectField
                label="Confidence"
                disabled={saving}
                onChange={(value) => controller.updateDraft({ confidence: value })}
                options={CONFIDENCE_LEVELS}
                testId="marker-confidence-input"
                value={draft.confidence}
              />
              <Field
                label="Found By"
                maxLength={120}
                disabled={saving}
                error={tooLong.foundBy ?? undefined}
                onChange={(value) => controller.updateDraft({ foundBy: value })}
                testId="marker-found-by-input"
                value={draft.foundBy}
              />
            </div>
          ) : null}

          {draft.type === 'hazard' ? (
            <div className="grid gap-4 md:grid-cols-2">
              <SelectField
                label="Hazard Type"
                disabled={saving}
                onChange={(value) => controller.updateDraft({ hazardType: value })}
                options={HAZARD_TYPES}
                testId="marker-hazard-type-input"
                value={draft.hazardType}
              />
              <SelectField
                label="Severity"
                disabled={saving}
                onChange={(value) => controller.updateDraft({ severity: value })}
                options={HAZARD_SEVERITIES}
                testId="marker-severity-input"
                value={draft.severity}
              />
            </div>
          ) : null}

          {draft.type === 'casualty' ? (
            <div className="grid gap-4 md:grid-cols-2">
              <SelectField
                label="Casualty Status"
                disabled={saving}
                error={isMissingField('condition') ? 'Required' : undefined}
                onChange={(value) => controller.updateDraft({ condition: value })}
                options={CASUALTY_CONDITIONS}
                testId="marker-condition-input"
                value={draft.condition}
              />
              <SelectField
                label="Evacuation Priority"
                disabled={saving}
                error={isMissingField('evacuationPriority') ? 'Required' : undefined}
                onChange={(value) => controller.updateDraft({ evacuationPriority: value })}
                options={EVACUATION_PRIORITIES}
                testId="marker-evacuation-priority-input"
                value={draft.evacuationPriority}
              />
              <Field
                label="Found By"
                maxLength={120}
                disabled={saving}
                error={tooLong.foundBy ?? undefined}
                onChange={(value) => controller.updateDraft({ foundBy: value })}
                testId="marker-found-by-input"
                value={draft.foundBy}
              />
              <section className="md:col-span-2 rounded-2xl border border-stone-800 bg-stone-950/40 p-4">
                <div>
                  <p className="text-xs uppercase tracking-[0.2em] text-stone-300">
                    Treatment Log
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-stone-400">
                    Add each treatment update as a separate timestamped entry. Earlier entries stay in
                    the log for handoff and review.
                  </p>
                </div>
                <TextAreaField
                  className="min-h-44 font-mono"
                  disabled={saving}
                  error={treatmentLogError ?? undefined}
                  label="Existing Treatment Notes"
                  maxLength={MAX_CASUALTY_TREATMENT_LOG_BYTES}
                  onChange={(value) => {
                    setTreatmentAppendError(null)
                    controller.updateDraft({ treatment: value })
                  }}
                  testId="marker-treatment-log-input"
                  value={draft.treatment}
                />
                <p
                  className="mt-1 text-xs text-stone-400"
                  data-testid="marker-treatment-log-budget"
                >
                  {treatmentLogBytes.toLocaleString('en-IE')} of{' '}
                  {MAX_CASUALTY_TREATMENT_LOG_BYTES.toLocaleString('en-IE')} UTF-8 bytes used.
                </p>
                <div className="mt-4 grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
                  <TextAreaField
                    className="min-h-28"
                    disabled={saving}
                    label="New Treatment Update"
                    maxLength={2_000}
                    onChange={(value) => {
                      setTreatmentAppendError(null)
                      controller.updatePendingTreatmentUpdate(value)
                    }}
                    testId="marker-treatment-update-input"
                    value={treatmentUpdate}
                  />
                  <button
                    className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm font-semibold text-emerald-100 disabled:cursor-not-allowed disabled:opacity-40"
                    data-testid="marker-treatment-append-btn"
                    disabled={saving || treatmentUpdate.trim() === ''}
                    onClick={() => {
                      try {
                        const treatment = appendTreatmentUpdate({
                          existingTreatment: draft.treatment,
                          note: treatmentUpdate,
                          timestamp: new Date(),
                          updatedBy: draft.updatedBy,
                        })
                        controller.updateDraft({ treatment })
                        controller.updatePendingTreatmentUpdate('')
                        setTreatmentAppendError(null)
                      } catch (error) {
                        setTreatmentAppendError(
                          error instanceof Error ? error.message : 'Treatment update could not be added.',
                        )
                      }
                    }}
                    type="button"
                  >
                    Add Update
                  </button>
                </div>
              </section>
            </div>
          ) : null}

          {hasCasualtyErrors ? (
            <p className="text-sm text-rose-300" data-testid="marker-casualty-validation-error" role="alert">
              Casualty markers require Name, Casualty Status, and Evacuation Priority before placement.
            </p>
          ) : null}

          <section className="mb-16 rounded-2xl border border-stone-800 bg-stone-950/40 p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="sar-meta-label">Evidence Attachment</p>
                <p className="sar-helper-text mt-1">
                  Attach a photo or file that should travel with this marker.
                </p>
              </div>
              {draft.attachmentPath !== null ? (
                <button
                  className="rounded-lg border border-stone-700 bg-stone-900 px-3 py-2 text-xs text-stone-200"
                  data-testid="marker-clear-attachment-btn"
                  disabled={saving}
                  onClick={() => {
                    resetAttachmentFeedback()
                    controller.clearAttachment()
                  }}
                  type="button"
                >
                  Clear
                </button>
              ) : null}
            </div>
            <label className="mt-2 block text-sm text-stone-200">
              <span className="text-xs uppercase tracking-[0.2em] text-stone-300">Choose File</span>
              <input
                className="mt-2 block w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100 file:mr-3 file:rounded-lg file:border-0 file:bg-amber-300/10 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-amber-100"
                data-testid="marker-attachment-input"
                disabled={saving}
                onChange={(event) => {
                  const file = event.target.files?.[0] ?? null
                  if (file !== null) {
                    resetAttachmentFeedback()
                    void controller.attachEvidence(file)
                    event.target.value = ''
                  }
                }}
                type="file"
              />
            </label>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p className="min-w-0 break-all text-sm text-stone-300" data-testid="marker-attachment-summary">
                {draft.attachmentName ?? 'No attachment selected.'}
              </p>
              {canOpenAttachment ? (
                <button
                  className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-50"
                  data-testid="marker-open-attachment-btn"
                  disabled={saving || attachmentFeedback?.kind === 'opening'}
                  onClick={() => void handleOpenAttachment()}
                  type="button"
                >
                  {attachmentFeedback?.kind === 'opening' ? 'Opening…' : 'Open attachment'}
                </button>
              ) : null}
            </div>
            {canOpenAttachment && attachmentFeedback?.kind === 'error' ? (
              <p className="mt-2 text-sm text-rose-300" role="alert">{attachmentFeedback.message}</p>
            ) : null}
            {canOpenAttachment && attachmentFeedback?.kind === 'sent' ? (
              <p className="mt-2 text-sm text-stone-300" role="status">Attachment sent to the photo viewer.</p>
            ) : null}
          </section>

          <div className="sticky bottom-0 -mx-5 -mb-5 flex flex-wrap justify-between gap-3 border-t border-stone-700 bg-stone-900/95 px-5 py-3 shadow-[0_-18px_36px_rgba(0,0,0,0.42)] backdrop-blur">
            {runtimeError !== null ? <p className="w-full text-sm text-rose-300" role="alert">{runtimeError}</p> : null}
            {discardConfirmationVisible ? (
              <div
                className="w-full rounded-xl border border-amber-300/40 bg-stone-950 p-3 text-sm text-amber-100"
                data-testid="marker-discard-confirmation"
                role="alert"
              >
                <p>Discard unsaved changes to this marker? Unsaved treatment updates will be lost.</p>
                <div className="mt-3 flex gap-2">
                  <button
                    className="rounded-lg border border-rose-300/50 bg-rose-400/20 px-3 py-2 text-sm text-rose-50 disabled:opacity-50"
                    data-testid="marker-discard-confirm-btn"
                    disabled={saving}
                    onClick={() => controller.closeDialog()}
                    type="button"
                  >
                    Discard changes
                  </button>
                  <button
                    className="rounded-lg border border-stone-500 bg-stone-900 px-3 py-2 text-sm text-stone-100"
                    data-testid="marker-discard-keep-btn"
                    onClick={keepEditing}
                    ref={keepEditingRef}
                    type="button"
                  >
                    Keep editing
                  </button>
                </div>
              </div>
            ) : null}
            {draft.type === 'casualty' && treatmentUpdate.trim() !== '' ? (
              <p className="w-full text-sm text-emerald-100" data-testid="marker-treatment-pending-note">
                The New Treatment Update will be added on Save.
              </p>
            ) : null}
            <div>
              {dialog.mode === 'edit' ? (
                deleteConfirmationVisible ? (
                  <div
                    className="rounded-xl border border-rose-400/40 bg-rose-950/40 p-3 text-sm text-rose-100"
                    data-testid="marker-delete-confirmation"
                  >
                    <p className="font-semibold">Retire this {draft.type === 'ipp_lkp' ? 'IPP/LKP' : draft.type} marker?</p>
                    <p className="mt-1 text-xs text-rose-100/80">
                      This removes the marker from the active map. Its revisions and audit evidence remain retained in mission history.
                    </p>
                    <div className="mt-3 flex gap-2">
                      <button
                        className="rounded-lg border border-rose-300/50 bg-rose-400/20 px-3 py-1.5 text-xs font-semibold text-rose-50"
                        data-testid="marker-delete-confirm-btn"
                        disabled={saving}
                        onClick={() => void controller.deleteEditingMarker()}
                        type="button"
                      >
                        Retire Marker
                      </button>
                      <button
                        className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-1.5 text-xs font-semibold text-stone-200"
                        data-testid="marker-delete-keep-btn"
                        onClick={() => hideDeleteConfirmation()}
                        type="button"
                      >
                        Keep
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-sm text-rose-100"
                    data-testid="marker-delete-btn"
                    disabled={saving}
                    onClick={() => showDeleteConfirmation()}
                    type="button"
                  >
                    Retire
                  </button>
                )
              ) : null}
            </div>
            <div className="flex gap-3">
              <button
                className="rounded-lg border border-stone-600 bg-stone-950 px-4 py-2 text-sm text-stone-200 disabled:opacity-50"
                disabled={saving}
                onClick={closeDialog}
                type="button"
              >
                Cancel
              </button>
              <button
                className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-100 disabled:opacity-50"
                data-testid="marker-save-btn"
                disabled={saving || (showDay && !dayReady) || hasCasualtyErrors || treatmentLogSizeError !== null}
                onClick={() => void controller.saveDraft().catch(() => {
                  // The runtime keeps the draft and displays the save error above.
                })}
                type="button"
              >
                {saving ? 'Saving...' : draft.type === 'clue' && (draft.receivedDay ?? null) !== (draft.originalDay ?? null)
                  ? 'Confirm day and save' : 'Save'}
              </button>
            </div>
          </div>
      </div>
    </DialogOverlay>
  )
}

function TextAreaField(props: {
  readonly label: string
  readonly value: string
  readonly disabled?: boolean
  readonly error?: string | undefined
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly className?: string
  readonly maxLength?: number
}) {
  const hasError = props.error !== undefined
  return (
    <label className="mt-3 block text-sm text-stone-200">
      <span className={`text-xs uppercase tracking-[0.2em] ${hasError ? 'text-rose-300' : 'text-stone-300'}`}>
        {props.label}{hasError ? ' *' : ''}
      </span>
      <textarea
        aria-invalid={hasError || undefined}
        className={`mt-2 w-full rounded-lg border bg-stone-950 px-3 py-2 text-sm text-stone-100 ${hasError ? 'border-rose-500' : 'border-stone-700'} ${props.className ?? ''}`}
        data-testid={props.testId}
        disabled={props.disabled}
        maxLength={props.maxLength}
        onChange={(event) => props.onChange(event.target.value)}
        value={props.value}
      />
      {hasError ? <span className="mt-1 block text-xs text-rose-300" role="alert">{props.error}</span> : null}
    </label>
  )
}

function Field(props: {
  readonly label: string
  readonly value: string
  readonly disabled?: boolean
  readonly error?: string | undefined
  readonly inputMode?: HTMLAttributes<HTMLInputElement>['inputMode']
  readonly max?: number
  readonly maxLength?: number
  readonly min?: number
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly type?: 'number' | 'text'
}) {
  const hasError = props.error !== undefined
  return (
    <label className="block text-sm text-stone-200">
      <span className={`text-xs uppercase tracking-[0.2em] ${hasError ? 'text-rose-300' : 'text-stone-300'}`}>
        {props.label}{hasError ? ' *' : ''}
      </span>
      <input
        aria-invalid={hasError || undefined}
        className={`mt-2 w-full rounded-lg border px-3 py-2 text-sm text-stone-100 bg-stone-950 ${hasError ? 'border-rose-500' : 'border-stone-700'}`}
        data-testid={props.testId}
        disabled={props.disabled}
        inputMode={props.inputMode}
        max={props.max}
        maxLength={props.maxLength}
        min={props.min}
        onChange={(event) => props.onChange(event.target.value)}
        type={props.type ?? 'text'}
        value={props.value}
      />
      {hasError ? <span className="mt-1 block text-xs text-rose-300">{props.error}</span> : null}
    </label>
  )
}

function SelectField<TOption extends string>(props: {
  readonly label: string
  readonly value: TOption | ''
  readonly disabled?: boolean
  readonly error?: string | undefined
  readonly onChange: (value: TOption | '') => void
  readonly options: readonly TOption[]
  readonly testId: string
}) {
  const hasError = props.error !== undefined
  return (
    <label className="block text-sm text-stone-200">
      <span className={`text-xs uppercase tracking-[0.2em] ${hasError ? 'text-rose-300' : 'text-stone-300'}`}>
        {props.label}{hasError ? ' *' : ''}
      </span>
      <select
        aria-invalid={hasError || undefined}
        className={`mt-2 w-full rounded-lg border px-3 py-2 text-sm text-stone-100 bg-stone-950 ${hasError ? 'border-rose-500' : 'border-stone-700'}`}
        data-testid={props.testId}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value as TOption | '')}
        value={props.value}
      >
        <option value="">Select...</option>
        {props.options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      {hasError ? <span className="mt-1 block text-xs text-rose-300">{props.error}</span> : null}
    </label>
  )
}

function ReadOnlyField(props: {
  readonly label: string
  readonly value: string
  readonly testId?: string
}) {
  return (
    <div
      className="rounded-2xl border border-stone-800 bg-stone-950/80 p-4"
      data-testid={props.testId}
    >
      <p className="text-xs uppercase tracking-[0.2em] text-stone-300">{props.label}</p>
      <p className="mt-2 text-sm text-stone-100">{props.value}</p>
    </div>
  )
}
