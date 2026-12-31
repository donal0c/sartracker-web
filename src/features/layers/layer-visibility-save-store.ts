import { create } from 'zustand'

/**
 * One drawing change that could not be saved, or helicopter change that failed, kept until that same change
 * succeeds or is dismissed. Helicopters share the drawings' notes [DON-466].
 */
export type DrawingFailure = {
  /** Identifies the one change this failure belongs to. */
  readonly key: string
  /** What the change was made to; a drawing unless it says otherwise. */
  readonly kind?: 'helicopter'
  readonly missionId: string
  /** The mission it was meant for, in the operator's words; shown once that mission is no longer the open one. */
  readonly missionName: string | null
  /** The whole sentence, for the announcer and anywhere a single line of text is shown. */
  readonly message: string
  /**
   * What failed, in two or three words ("Not moved", "Not saved", "Not retired"). A note opens
   * with this, then the drawing's name cut to one line, so a long name never pushes the
   * failure itself out of view [DON-406].
   */
  readonly headline?: string
  /** The drawing's name, or the aircraft's call sign. */
  readonly subject?: string
  /** The reason and what it means, after the headline. */
  readonly detail?: string
}

/**
 * Shared state of show/hide saves for the Layers and People panels [DON-406].
 * `pending` counts saves under way: the panels hold their ticks still until
 * each one commits, so a second click can never act on a state that was not
 * saved. `error` is the last failed show or hide in words a volunteer can act
 * on; it lives here, not in a panel, so it is still shown after the panel is
 * closed and reopened, and clears when a later show or hide succeeds.
 *
 * `drawingFailures` holds one entry per drawing change that could not be
 * saved. They are separate entries so that one drawing saving never removes
 * the warning that another did not. Unlike a failed show or hide, they are
 * shown whatever mission is open: a drawing refused because its mission was
 * finished must still be reported, so the note names that mission.
 */
export type LayerVisibilitySaveState = {
  readonly pending: number
  /** The last failed save, with the mission it was made in; shown only while that mission is open. */
  readonly error: { readonly missionId: string | null; readonly message: string } | null
  readonly drawingFailures: readonly DrawingFailure[]
}

export const useLayerVisibilitySaveStore = create<LayerVisibilitySaveState>(() => ({
  pending: 0,
  error: null,
  drawingFailures: [],
}))

/** Words for a failed show/hide save; the map and ticks already show what was saved. */
export function describeVisibilitySaveFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : 'unknown error'
  return `What is shown on the map could not be saved (${reason}). Nothing was changed: the map and ticks show what was saved. Try again; if it keeps failing, open More, then Diagnostics.`
}

/** Records that one drawing change failed, replacing an earlier failure of the same change. */
export function reportDrawingFailure(failure: DrawingFailure): void {
  useLayerVisibilitySaveStore.setState((state) => ({
    drawingFailures: [...state.drawingFailures.filter((earlier) => earlier.key !== failure.key), failure],
  }))
}

/**
 * The line above the notes: how many changes failed, and of what kind when they are all the same.
 * A failed helicopter change may still have been recorded, so a count with one in it says "may not".
 */
export function describeFailureCount(failures: readonly DrawingFailure[]): string {
  const helicopters = failures.filter((failure) => failure.kind === 'helicopter').length
  const kind = helicopters === failures.length ? 'helicopter ' : ''
  if (helicopters > 0) return `${failures.length === 1 ? 'A' : failures.length} ${kind}change${failures.length === 1 ? '' : 's'} may not have been saved.`
  return failures.length === 1 ? 'A drawing change was not saved.' : `${failures.length} drawing changes were not saved.`
}

/** The words for one drawing failure, saying which mission it was for when that mission is not the open one. */
export function describeDrawingFailure(failure: DrawingFailure, openMissionId: string | null): string {
  if (failure.missionId === openMissionId) return failure.message
  return `${failure.message} It was for ${failure.missionName === null ? 'another mission' : `mission "${failure.missionName}"`}, which is no longer open.`
}

/**
 * The parts of one drawing failure's note: what failed, the drawing, then the reason, with
 * the mission it was for when that is not the open one. A failure recorded without parts
 * is shown as its whole sentence.
 */
export function describeDrawingFailureParts(failure: DrawingFailure, openMissionId: string | null): {
  readonly headline: string | null
  readonly subject: string | null
  readonly detail: string
} {
  if (failure.headline === undefined || failure.detail === undefined) {
    return { headline: null, subject: null, detail: describeDrawingFailure(failure, openMissionId) }
  }
  const elsewhere = failure.missionId === openMissionId
    ? ''
    : ` It was for ${failure.missionName === null ? 'another mission' : `mission "${failure.missionName}"`}, which is no longer open.`
  return { headline: failure.headline, subject: failure.subject ?? null, detail: `${failure.detail}${elsewhere}` }
}

/** Removes the failure of one drawing change (it has now succeeded, or was dismissed); no other entry is touched. */
export function clearDrawingFailure(key: string): void {
  useLayerVisibilitySaveStore.setState((state) => state.drawingFailures.some((failure) => failure.key === key)
    ? { drawingFailures: state.drawingFailures.filter((failure) => failure.key !== key) }
    : {})
}

/** The failure note to show while this mission is open, or null; a failed show or hide from another mission is never shown. */
export function currentVisibilitySaveError(missionId: string | null): string | null {
  return selectVisibilitySaveError(missionId)(useLayerVisibilitySaveStore.getState())
}

/** React selector form of {@link currentVisibilitySaveError}: the failed show or hide for this mission, and every drawing failure. */
export function selectVisibilitySaveError(missionId: string | null): (state: LayerVisibilitySaveState) => string | null {
  return (state) => {
    const messages = [
      ...(state.error !== null && state.error.missionId === missionId ? [state.error.message] : []),
      ...state.drawingFailures.map((failure) => describeDrawingFailure(failure, missionId)),
    ]
    return messages.length === 0 ? null : messages.join(' ')
  }
}
