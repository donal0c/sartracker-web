import { pruneDayExclusions } from '../outings/day-items'
import type { Drawing, MissionStore, UpsertDrawingInput } from '../../infrastructure/mission-store/tauri-mission-store'
import { buildDrawingInput, createDraftFromDrawing } from './drawing-builders'
import { buildMovedTextLabelDrawingInput } from './drawing-persistence/text-label-drawing-persistence'
import {
  appendDrawingSketchPoint,
  beginDrawingDialogAtPoint,
  beginDrawingEdit,
  cancelActiveDrawingTool,
  closeDrawingDialog,
  createDrawingRuntimeMutableState,
  completeDrawingSketch,
  selectDrawing,
  setActiveDrawingTool,
  snapshotDrawingRuntimeState,
  updateDrawingDraft,
} from './drawing-runtime-editor'
import {
  applyDrawingDeleteFailure,
  applyDrawingDeleteSuccess,
  applyDrawingMissionRefreshFailure,
  applyDrawingMissionRefreshSuccess,
  applyDrawingSaveFailure,
  applyDrawingSaveSuccess,
  beginDrawingDelete,
  beginDrawingMissionRefresh,
  beginDrawingSave,
  getNextDrawingDisplayOrder,
} from './drawing-runtime-session'
import type { DrawingRuntimeState } from './drawing-store'
import type { DrawingDraft, DrawingTool } from './drawing-types'
import { assertValidWgs84Coordinate } from './drawing-math'
import { DrawingInputValidationError } from './drawing-persistence/shared'

type DrawingStoreBoundary = Pick<
  MissionStore,
  'listDrawings' | 'upsertDrawing' | 'deleteDrawing'
>

type StartDrawingRuntimeDependencies = {
  readonly drawingStore: DrawingStoreBoundary
  readonly applyRuntime: (runtime: DrawingRuntimeState) => void
  /**
   * Saves a new drawing and shows its layer as one store transaction, so a new
   * drawing never lands in a hidden layer and the runtime never orders a
   * reveal before a save [DON-406]. Edits use `drawingStore.upsertDrawing`.
   */
  readonly saveNewDrawing: (input: UpsertDrawingInput) => Promise<Drawing>
  /**
   * Records that one drawing change (one drawing's save, retire or label
   * move) failed, under a key for that change alone, so it is never silent and
   * never lands in another drawing's dialog. It is reported even when the
   * mission has changed since, with the name of the mission it was for [DON-406].
   */
  readonly reportFailure?: (failure: {
    readonly key: string
    readonly missionId: string
    readonly missionName: string | null
    readonly message: string
    readonly headline: string
    readonly subject?: string
    readonly detail: string
  }) => void
  /** Removes the failure recorded under one key: that same change has now succeeded, or its dialog was closed. */
  readonly clearFailure?: (key: string) => void
  /** The open mission's name, read when a request is made so a later failure can name it. */
  readonly missionName?: (missionId: string) => string | null
}

export type DrawingRuntimeController = {
  readonly refreshMission: (missionId: string | null) => Promise<void>
  /** Reads the open mission's drawings again after they failed to load, leaving the tool, shape and form in use alone [DON-493]. */
  readonly retryLoad: () => Promise<void>
  readonly setActiveTool: (tool: DrawingTool) => void
  readonly cancelActiveTool: () => void
  readonly appendSketchPoint: (lon: number, lat: number) => void
  readonly completeSketch: () => void
  readonly beginDialogAtPoint: (
    tool: Extract<DrawingTool, 'range_ring' | 'bearing_line' | 'search_sector' | 'text_label'>,
    lon: number,
    lat: number,
  ) => void
  readonly beginEdit: (drawingId: string) => void
  readonly updateDraft: (draft: DrawingDraft | ((current: DrawingDraft) => DrawingDraft)) => void
  readonly closeDialog: () => void
  readonly saveDialog: () => Promise<Drawing | null>
  readonly moveTextLabel: (drawingId: string, lon: number, lat: number) => Promise<Drawing | null>
  readonly deleteSelectedDrawing: () => Promise<boolean>
  readonly selectDrawing: (drawingId: string | null) => void
}

/**
 * Starts the drawing runtime controller used by the map, dialog, and mission bridges.
 */
export async function startDrawingRuntime(
  dependencies: StartDrawingRuntimeDependencies,
): Promise<DrawingRuntimeController> {
  const state = createDrawingRuntimeMutableState()
  // Every save, retire and label move is its own request, and its reply may
  // change only what that request asked for [DON-406]. `owner` is the request
  // the open dialog (or, with none open, the selection) is waiting on: only
  // that reply may release it. Closing the dialog or opening another starts a
  // new session, which no earlier reply owns.
  let lastRequestId = 0
  /** The newest list request. Only its answer or failure may change what is shown [DON-465]. */
  let refreshToken = 0
  let missionSession = 0
  let dialogSession = 0
  let owner: number | null = null
  /** The failure the open dialog is showing beside Save; closing that dialog clears it, as the operator has seen it. */
  let shownFailureKey: string | null = null
  const retiring = new Set<string>()
  /** Labels with a move not yet answered. An editor for one holds still until it is, so it never saves the old place. */
  const moving = new Map<string, number>()

  publishRuntime()

  return {
    refreshMission: async (missionId) => {
      if (missionId !== state.activeMissionId) missionSession++
      endDialogSession()
      beginDrawingMissionRefresh(state, missionId)
      publishRuntime()
      await loadDrawings(missionId)
    },
    retryLoad: async () => {
      if (state.activeMissionId === null || state.loadError === null || state.loading) return
      state.loading = true
      publishRuntime()
      await loadDrawings(state.activeMissionId)
    },
    setActiveTool: (tool) => edit(() => setActiveDrawingTool(state, tool)),
    cancelActiveTool: () => edit(() => cancelActiveDrawingTool(state)),
    appendSketchPoint: (lon, lat) => edit(() => appendDrawingSketchPoint(state, lon, lat)),
    completeSketch: () => edit(() => completeDrawingSketch(state)),
    beginDialogAtPoint: (tool, lon, lat) => edit(() => beginDrawingDialogAtPoint(state, tool, lon, lat)),
    beginEdit: (drawingId) => edit(() => beginDrawingEdit(state, drawingId)),
    // Editing the draft keeps the session: it is still the same dialog.
    updateDraft: (draft) => {
      updateDrawingDraft(state, draft)
      publishRuntime()
    },
    closeDialog: () => edit(() => closeDrawingDialog(state)),
    saveDialog: async () => {
      if (state.activeMissionId === null || state.dialog === null || owner !== null || state.saving) {
        return null
      }

      const missionId = state.activeMissionId
      const dialog = state.dialog
      const session = missionSession
      const requestId = ++lastRequestId
      // Keyed by the drawing, so a later save of the same drawing clears an
      // earlier failure; a drawing not yet saved has only its dialog.
      const failureKey = dialog.draft.id === null ? `new:${dialogSession}` : `save:${dialog.draft.id}`
      const report = failureReporter(missionId, failureKey)
      let savedName: string | undefined
      owner = requestId
      beginDrawingSave(state)
      publishRuntime()

      try {
        const original = dialog.original
        if (original?.type === 'line' || original?.type === 'bearing_line'
          || original?.type === 'range_ring' || original?.type === 'search_sector' || original?.type === 'search_area') {
          const current = state.drawings.find((drawing) => drawing.id === original.id)
          if (current === undefined || current.updated_at !== original.updated_at
            || current.geometry_json !== original.geometry_json || current.metadata_json !== original.metadata_json
            || current.label !== original.label) {
            throw new RangeError('This drawing changed while it was open. Reopen it before saving.')
          }
        }
        const input = buildDrawingInput({
          missionId,
          displayOrder: getNextDrawingDisplayOrder(state, dialog.draft.id),
          draft: dialog.draft,
          original,
        })
        savedName = input.name
        const drawing = dialog.mode === 'create'
          ? await dependencies.saveNewDrawing(input)
          : await dependencies.drawingStore.upsertDrawing(input)
        dependencies.clearFailure?.(failureKey)
        // Answered after its mission closed: saved there; the open mission is not touched.
        if (state.activeMissionId !== missionId || session !== missionSession) return null

        applyDrawingSaveSuccess(state, drawing, release(requestId))
        pruneDayExclusions(missionId, 'search_area', drawing.id, drawing)
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        const expected = isExpectedDrawingValidationError(runtimeError)
        const reason = toErrorMessage(runtimeError).replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '')
        // Reported whatever has happened since, even a change of mission: a
        // refused save is never silent.
        if (!expected) {
          report({
            headline: 'Not saved',
            subject: savedName,
            detail: dialog.mode === 'create'
              ? `The new drawing could not be saved (${reason}). Nothing was changed.`
              : `The change could not be saved (${reason}). Nothing was changed.`,
          })
        }
        // Its own dialog, if still open, keeps the drawn shape and details
        // with the reason beside Save, and Save works again.
        if (state.activeMissionId === missionId && release(requestId)) {
          if (!expected) shownFailureKey = failureKey
          applyDrawingSaveFailure(state, dialog.mode === 'create' && !expected
            ? `Not saved (${reason}). Your drawing and details are kept; press Save to try again, or Cancel.`
            : reason)
          publishRuntime()
        }
        if (expected) {
          return null
        }
        throw runtimeError
      }
    },
    moveTextLabel: async (drawingId, lon, lat) => {
      if (state.activeMissionId === null) {
        return null
      }

      try {
        assertValidWgs84Coordinate(lon, lat, 'text label point')
      } catch (runtimeError) {
        state.error = toErrorMessage(runtimeError)
        publishRuntime()
        return null
      }

      const target = state.drawings.find((candidate) => candidate.id === drawingId)
      if (target === undefined || target.type !== 'text_label') {
        return null
      }

      // A move waits on nothing and holds no other drawing: its reply updates
      // that label in the list and never another dialog, its error or its Save.
      const missionId = state.activeMissionId
      const failureKey = `move:${drawingId}`
      const report = failureReporter(missionId, failureKey)
      moving.set(drawingId, (moving.get(drawingId) ?? 0) + 1)
      holdEditorOfMovingLabel()
      publishRuntime()
      try {
        const moved = await dependencies.drawingStore.upsertDrawing(
          buildMovedTextLabelDrawingInput(target, lon, lat),
        )
        dependencies.clearFailure?.(failureKey)
        if (state.activeMissionId !== missionId) return null

        applyDrawingSaveSuccess(state, moved, false)
        return moved
      } catch (runtimeError) {
        report({
          headline: 'Not moved',
          subject: target.name,
          detail: `The text label could not be moved (${toErrorMessage(runtimeError)}). It is still where it was saved.`,
        })
        throw runtimeError
      } finally {
        const remaining = (moving.get(drawingId) ?? 1) - 1
        if (remaining > 0) moving.set(drawingId, remaining)
        else moving.delete(drawingId)
        if (state.activeMissionId === missionId) {
          releaseEditorOfMovedLabel(drawingId)
          publishRuntime()
        }
      }
    },
    deleteSelectedDrawing: async () => {
      const drawingId = state.selectedDrawingId
      if (drawingId === null || owner !== null || retiring.has(drawingId)) {
        return false
      }

      const missionId = state.activeMissionId
      const requestId = ++lastRequestId
      const failureKey = `retire:${drawingId}`
      const report = missionId === null ? () => undefined : failureReporter(missionId, failureKey)
      const name = state.drawings.find((candidate) => candidate.id === drawingId)?.name ?? 'The drawing'
      owner = requestId
      retiring.add(drawingId)
      beginDrawingDelete(state)
      publishRuntime()

      try {
        const didDelete = await dependencies.drawingStore.deleteDrawing(drawingId)
        if (didDelete) dependencies.clearFailure?.(failureKey)
        if (state.activeMissionId !== missionId) return didDelete
        if (!didDelete) {
          if (release(requestId)) state.saving = false
          publishRuntime()
          return false
        }

        applyDrawingDeleteSuccess(state, drawingId, release(requestId))
        pruneDayExclusions(missionId, 'search_area', drawingId)
        publishRuntime()
        return true
      } catch (runtimeError) {
        if (state.activeMissionId === missionId && release(requestId)) {
          applyDrawingDeleteFailure(state, toErrorMessage(runtimeError))
          publishRuntime()
        } else {
          report({ headline: 'Not retired', subject: name, detail: `It could not be retired (${toErrorMessage(runtimeError)}). Nothing was changed.` })
        }
        throw runtimeError
      } finally {
        retiring.delete(drawingId)
      }
    },
    selectDrawing: (drawingId) => {
      selectDrawing(state, drawingId)
      publishRuntime()
    },
  }

  /** Reads one mission's drawings. Only the newest request's answer or failure changes what is shown [DON-465]. */
  async function loadDrawings(missionId: string | null): Promise<void> {
    const token = ++refreshToken
    if (missionId === null) return
    try {
      const drawings = await dependencies.drawingStore.listDrawings(missionId)
      if (token !== refreshToken) return
      applyDrawingMissionRefreshSuccess(state, drawings)
      publishRuntime()
    } catch (runtimeError) {
      if (token !== refreshToken) return
      applyDrawingMissionRefreshFailure(state, toErrorMessage(runtimeError))
      publishRuntime()
      throw runtimeError
    }
  }

  /**
   * Runs one editor step and publishes. A step that closes the dialog or
   * opens another ends the session: nothing is waiting any more, so a drawing
   * opened while an earlier one is still being saved takes edits and can be
   * saved itself, and the earlier reply finds it owns nothing [DON-406].
   */
  function edit(step: () => void): void {
    const dialogBefore = state.dialog
    step()
    if (state.dialog !== dialogBefore) {
      endDialogSession()
      holdEditorOfMovingLabel()
    }
    publishRuntime()
  }

  /** Ends the dialog session. A failure shown in that dialog has been seen, so its note goes with it. */
  function endDialogSession(): void {
    if (shownFailureKey !== null) dependencies.clearFailure?.(shownFailureKey)
    shownFailureKey = null
    dialogSession += 1
    owner = null
    state.saving = false
  }

  /** Makes the reporter for one request, with its mission and that mission's name fixed when the request is made. */
  function failureReporter(
    missionId: string,
    key: string,
  ): (parts: { readonly headline: string; readonly subject?: string | undefined; readonly detail: string }) => void {
    const missionName = dependencies.missionName?.(missionId) ?? null
    // The note opens with what failed, then the drawing, then why [DON-406].
    return ({ headline, subject, detail }) => dependencies.reportFailure?.({
      key, missionId, missionName, headline, detail,
      ...(subject === undefined ? {} : { subject }),
      message: subject === undefined ? `${headline}. ${detail}` : `${headline}: "${subject}". ${detail}`,
    })
  }

  /**
   * An editor opened on a label whose move has not been answered holds still,
   * as its own save would: it copied the label's place before the move, and
   * saving that would put the label back [DON-406].
   */
  function holdEditorOfMovingLabel(): void {
    const draft = state.dialog?.mode === 'edit' ? state.dialog.draft : null
    if (owner === null && draft !== null && draft.id !== null && moving.has(draft.id)) state.saving = true
  }

  /**
   * Every move of this label is answered: an editor held for them takes the
   * label as last saved and can be used. It never keeps a place copied when
   * it was opened, whichever of the moves saved or failed: each move that
   * saved is already in the list, so the list holds what the store holds.
   */
  function releaseEditorOfMovedLabel(drawingId: string): void {
    if (owner !== null || moving.has(drawingId)) return
    if (state.dialog?.mode !== 'edit' || state.dialog.draft.id !== drawingId) return
    const saved = state.drawings.find((candidate) => candidate.id === drawingId)
    if (saved !== undefined) state.dialog = { mode: 'edit', draft: createDraftFromDrawing(saved) }
    state.saving = false
  }

  /** True, once, if this request is the one being waited on: it may then close or release the dialog. */
  function release(requestId: number): boolean {
    if (owner !== requestId) return false
    owner = null
    return true
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(snapshotDrawingRuntimeState(state))
  }
}

/**
 * Converts an unknown runtime error into an operator-visible message.
 */
function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message
  }

  return 'Drawing operation failed.'
}

function isExpectedDrawingValidationError(error: unknown): boolean {
  return error instanceof DrawingInputValidationError
}
