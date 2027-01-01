import { describe, expect, it, vi } from 'vitest'

import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { startDrawingRuntime as startRuntime } from '../../src/features/drawings/start-drawing-runtime'

type RuntimeDependencies = Parameters<typeof startRuntime>[0]
/** Unless a case says otherwise, a new drawing is saved through the same mock as an edit. */
const startDrawingRuntime = (
  dependencies: Omit<RuntimeDependencies, 'saveNewDrawing'> & Partial<Pick<RuntimeDependencies, 'saveNewDrawing'>>,
) => startRuntime({ saveNewDrawing: dependencies.drawingStore.upsertDrawing, ...dependencies })

describe('startDrawingRuntime', () => {
  it('loads drawings for the active mission', async () => {
    const drawing = createDrawing()
    const applyRuntime = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([drawing]),
        upsertDrawing: vi.fn(),
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')

    expect(applyRuntime).toHaveBeenLastCalledWith({
      activeMissionId: 'mission-1',
      drawings: [drawing],
      loading: false,
      saving: false,
      error: null,
      loadError: null,
      activeTool: 'select',
      sketch: null,
      dialog: null,
      selectedDrawingId: null,
    })
  })

  describe('an out-of-date drawing answer never replaces the open mission\'s drawings [DON-465]', () => {
    /** A runtime whose drawing lists are answered by the test, in whatever order it chooses. */
    async function withHeldLists() {
      const answers: Array<{ readonly resolve: (drawings: Drawing[]) => void; readonly reject: (error: Error) => void }> = []
      const applyRuntime = vi.fn()
      const runtime = await startDrawingRuntime({
        drawingStore: {
          listDrawings: vi.fn(() => new Promise<Drawing[]>((resolve, reject) => { answers.push({ resolve, reject }) })),
          upsertDrawing: vi.fn(),
          deleteDrawing: vi.fn(),
        },
        applyRuntime,
      })
      return { runtime, answers, state: () => applyRuntime.mock.lastCall?.[0] }
    }
    const drawingA = { ...createDrawing(), id: 'drawing-a', mission_id: 'mission-1' }
    const drawingB = { ...createDrawing(), id: 'drawing-b', mission_id: 'mission-2' }

    it.each(['answer', 'failure'] as const)('ignores the previous mission\'s late %s, before or after the open mission has loaded', async (late) => {
      for (const order of ['late first', 'late last'] as const) {
        const { runtime, answers, state } = await withHeldLists()
        const first = runtime.refreshMission('mission-1')
        const second = runtime.refreshMission('mission-2')
        const answerLate = () => {
          if (late === 'answer') answers[0].resolve([drawingA])
          else answers[0].reject(new Error('Old mission error'))
          return first
        }
        if (order === 'late first') {
          await answerLate()
          expect(state()).toMatchObject({ activeMissionId: 'mission-2', drawings: [], loading: true, error: null })
        }
        answers[1].resolve([drawingB])
        await second
        if (order === 'late last') await answerLate()
        expect(state()).toMatchObject({ activeMissionId: 'mission-2', drawings: [drawingB], loading: false, error: null })
      }
    })

    it('keeps the newest list after leaving and returning to the same mission', async () => {
      const { runtime, answers, state } = await withHeldLists()
      const first = runtime.refreshMission('mission-1')
      const between = runtime.refreshMission('mission-2')
      const returned = runtime.refreshMission('mission-1')
      const newer = { ...drawingA, name: 'Newer' }
      answers[2].resolve([newer])
      await returned
      answers[1].resolve([drawingB])
      answers[0].resolve([drawingA])
      await Promise.all([first, between])
      expect(state()).toMatchObject({ activeMissionId: 'mission-1', drawings: [newer], loading: false })
    })

    it('ignores an answer that arrives after the mission was closed', async () => {
      const { runtime, answers, state } = await withHeldLists()
      const first = runtime.refreshMission('mission-1')
      await runtime.refreshMission(null)
      answers[0].resolve([drawingA])
      await first
      expect(state()).toMatchObject({ activeMissionId: null, drawings: [], loading: false })
    })

    it('takes the previous mission\'s drawings off at once, but keeps them while the same mission reloads', async () => {
      const { runtime, answers, state } = await withHeldLists()
      const first = runtime.refreshMission('mission-1')
      answers[0].resolve([drawingA])
      await first
      void runtime.refreshMission('mission-1')
      expect(state()).toMatchObject({ drawings: [drawingA], loading: true })
      void runtime.refreshMission('mission-2')
      expect(state()).toMatchObject({ activeMissionId: 'mission-2', drawings: [], loading: true })
    })

    it('still shows and throws the open mission\'s own load failure', async () => {
      const { runtime, answers, state } = await withHeldLists()
      const loading = runtime.refreshMission('mission-1')
      answers[0].reject(new Error('Load failed'))
      await expect(loading).rejects.toThrow('Load failed')
      expect(state()).toMatchObject({ drawings: [], loading: false, error: null, loadError: 'Load failed' })
    })
  })

  it('clears drawings when the mission becomes null', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing: vi.fn(),
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission(null)

    expect(applyRuntime).toHaveBeenLastCalledWith({
      activeMissionId: null,
      drawings: [],
      loading: false,
      saving: false,
      error: null,
      loadError: null,
      activeTool: 'select',
      sketch: null,
      dialog: null,
      selectedDrawingId: null,
    })
  })

  it('creates a line draft from sketch points and persists it', async () => {
    const upsertDrawing = vi.fn().mockResolvedValue({
      ...createDrawing(),
      type: 'line',
      name: 'Track line',
    })
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing,
        deleteDrawing: vi.fn(),
      },
      applyRuntime: vi.fn(),
    })

    await runtime.refreshMission('mission-1')
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(-9.744, 51.999)
    runtime.appendSketchPoint(-9.734, 52.009)
    runtime.completeSketch()
    runtime.updateDraft({
      id: null,
      type: 'line',
      name: 'Track line',
      description: '',
      points: [
        [-9.744, 51.999],
        [-9.734, 52.009],
      ],
    })
    await runtime.saveDialog()

    expect(upsertDrawing).toHaveBeenCalledWith(
      expect.objectContaining({
        mission_id: 'mission-1',
        type: 'line',
        name: 'Track line',
      }),
    )
  })

  describe('saving a new drawing is one store call, never a reveal followed by a save [DON-406]', () => {
    const saved = { ...createDrawing(), type: 'line' as const, name: 'Track line' }
    /** A runtime with a line drawn and its dialog open; the new-drawing save is held until answered. */
    async function withLineDialog() {
      const answers: Array<{ readonly resolve: (drawing: Drawing) => void; readonly reject: (error: Error) => void }> = []
      const saveNewDrawing = vi.fn(() => new Promise<Drawing>((resolve, reject) => { answers.push({ resolve, reject }) }))
      const upsertDrawing = vi.fn()
      const applyRuntime = vi.fn()
      const runtime = await startRuntime({
        drawingStore: { listDrawings: vi.fn().mockResolvedValue([]), upsertDrawing, deleteDrawing: vi.fn() },
        saveNewDrawing,
        applyRuntime,
      })
      await runtime.refreshMission('mission-1')
      const drawLine = (name: string) => {
        runtime.setActiveTool('line')
        runtime.appendSketchPoint(-9.744, 51.999)
        runtime.appendSketchPoint(-9.734, 52.009)
        runtime.completeSketch()
        runtime.updateDraft((draft) => ({ ...draft, name }))
      }
      drawLine('Track line')
      return { runtime, saveNewDrawing, upsertDrawing, answers, drawLine, state: () => applyRuntime.mock.lastCall?.[0] }
    }

    it('never restores an old drawing into a reopened mission [DON-100]', async () => {
      const { runtime, answers, state } = await withLineDialog()
      const pending = runtime.saveDialog()
      await runtime.refreshMission('mission-2')
      await runtime.refreshMission('mission-1')
      answers[0].resolve(saved)
      await pending
      expect(state().drawings).toEqual([])
    })

    it('sends a new drawing at once, in one call, for the mission it was drawn in', async () => {
      const { runtime, saveNewDrawing, upsertDrawing, answers, state } = await withLineDialog()
      const saving = runtime.saveDialog()
      // Sent in the same turn as the press: nothing is waited for first.
      expect(saveNewDrawing).toHaveBeenCalledTimes(1)
      expect(saveNewDrawing).toHaveBeenCalledWith(expect.objectContaining({ mission_id: 'mission-1', type: 'line', name: 'Track line' }))
      answers[0].resolve(saved)
      expect(await saving).toBe(saved)
      expect(upsertDrawing).not.toHaveBeenCalled()
      expect(state()).toMatchObject({ dialog: null, saving: false, drawings: [saved], activeTool: 'select' })
    })

    it('saves an edit through the plain upsert, which never changes what is shown', async () => {
      const drawing = { ...saved, geometry_json: JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] }) }
      const upsertDrawing = vi.fn().mockResolvedValue(drawing)
      const saveNewDrawing = vi.fn()
      const runtime = await startRuntime({
        drawingStore: { listDrawings: vi.fn().mockResolvedValue([drawing]), upsertDrawing, deleteDrawing: vi.fn() },
        saveNewDrawing,
        applyRuntime: vi.fn(),
      })
      await runtime.refreshMission('mission-1')
      runtime.beginEdit(drawing.id)
      await runtime.saveDialog()
      expect(saveNewDrawing).not.toHaveBeenCalled()
      expect(upsertDrawing).toHaveBeenCalledTimes(1)
    })

    it('a failed save keeps the drawn shape in the dialog with a plain message, and Save works again', async () => {
      const { runtime, saveNewDrawing, answers, state } = await withLineDialog()
      const first = runtime.saveDialog().catch((error: unknown) => error)
      answers[0].reject(new Error('disk unavailable'))
      expect(await first).toBeInstanceOf(Error)
      expect(state().saving).toBe(false)
      expect(state().dialog?.draft).toMatchObject({ type: 'line', name: 'Track line' })
      expect(state().error).toMatch(/^Not saved \(disk unavailable\)\. Your drawing and details are kept; press Save to try again, or Cancel\.$/u)

      const second = runtime.saveDialog()
      answers[1].resolve(saved)
      await second
      expect(saveNewDrawing).toHaveBeenCalledTimes(2)
      expect(state()).toMatchObject({ dialog: null, saving: false, error: null })
    })

    it('editing while a save is in flight never leaves Save disabled, and what closes is what was saved [DON-406 r5]', async () => {
      // Codex review round 5: an edit during the wait left the dialog on "Saving...".
      const { runtime, saveNewDrawing, answers, state } = await withLineDialog()
      const saving = runtime.saveDialog()
      runtime.updateDraft((draft) => ({ ...draft, description: 'typed during the save' }))
      // A second press while the first is in flight sends nothing more.
      expect(await runtime.saveDialog()).toBeNull()
      answers[0].resolve(saved)
      await saving
      expect(saveNewDrawing).toHaveBeenCalledTimes(1)
      expect(state()).toMatchObject({ dialog: null, saving: false })
    })

    it('cancelling while a save is in flight never leaves Save disabled for the next drawing [DON-406 r5]', async () => {
      const { runtime, saveNewDrawing, answers, drawLine, state } = await withLineDialog()
      const saving = runtime.saveDialog()
      runtime.closeDialog()
      answers[0].resolve(saved)
      await saving
      // The save had already been sent, so the drawing exists and is listed.
      expect(state()).toMatchObject({ saving: false, dialog: null, drawings: [saved] })

      drawLine('Second line')
      expect(state().saving).toBe(false)
      const next = runtime.saveDialog()
      expect(saveNewDrawing).toHaveBeenCalledTimes(2)
      answers[1].resolve({ ...saved, id: 'drawing-2', name: 'Second line' })
      await next
      expect(state()).toMatchObject({ saving: false, dialog: null })
    })

    it('a drawing begun after cancelling is not closed by the earlier save finishing', async () => {
      const { runtime, answers, drawLine, state } = await withLineDialog()
      const saving = runtime.saveDialog()
      runtime.closeDialog()
      drawLine('Second line')
      answers[0].resolve(saved)
      await saving
      expect(state().dialog?.draft).toMatchObject({ type: 'line' })
      expect(state().saving).toBe(false)
    })

    it('a save answered after another drawing was opened never changes what Retire acts on [DON-406 r6]', async () => {
      // Codex review round 6: save A, close, open B; A's answer made A the
      // selected drawing, and Retire in B's dialog retired A.
      const existing = { ...saved, id: 'drawing-b', name: 'Existing B', geometry_json: JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] }) }
      const answers: Array<(drawing: Drawing) => void> = []
      const deleteDrawing = vi.fn().mockResolvedValue(true)
      const applyRuntime = vi.fn()
      const runtime = await startRuntime({
        drawingStore: { listDrawings: vi.fn().mockResolvedValue([existing]), upsertDrawing: vi.fn(), deleteDrawing },
        saveNewDrawing: vi.fn(() => new Promise<Drawing>((resolve) => { answers.push(resolve) })),
        applyRuntime,
      })
      const state = () => applyRuntime.mock.lastCall?.[0]
      await runtime.refreshMission('mission-1')
      runtime.setActiveTool('line')
      runtime.appendSketchPoint(-9.744, 51.999)
      runtime.appendSketchPoint(-9.734, 52.009)
      runtime.completeSketch()
      runtime.updateDraft((draft) => ({ ...draft, name: 'New A' }))
      const savingA = runtime.saveDialog()
      runtime.closeDialog()
      runtime.beginEdit(existing.id)
      expect(state().selectedDrawingId).toBe(existing.id)

      answers[0]({ ...saved, id: 'drawing-a', name: 'New A' })
      await savingA

      // A is listed; B's dialog and selection are untouched.
      expect(state().drawings.map((drawing: Drawing) => drawing.id).sort()).toEqual(['drawing-a', 'drawing-b'])
      expect(state().selectedDrawingId).toBe(existing.id)
      expect(state().dialog?.draft).toMatchObject({ id: existing.id })
      expect(await runtime.deleteSelectedDrawing()).toBe(true)
      expect(deleteDrawing).toHaveBeenCalledTimes(1)
      expect(deleteDrawing).toHaveBeenCalledWith(existing.id)
    })

    it('a retire answered after another drawing was opened removes only the retired drawing and leaves the open dialog alone [DON-406 r6]', async () => {
      const geometry = JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] })
      const drawingB = { ...saved, id: 'drawing-b', name: 'B', geometry_json: geometry }
      const drawingC = { ...saved, id: 'drawing-c', name: 'C', geometry_json: geometry }
      let answer: (deleted: boolean) => void = () => undefined
      const applyRuntime = vi.fn()
      const runtime = await startRuntime({
        drawingStore: {
          listDrawings: vi.fn().mockResolvedValue([drawingB, drawingC]), upsertDrawing: vi.fn(),
          deleteDrawing: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve })),
        },
        saveNewDrawing: vi.fn(),
        applyRuntime,
      })
      const state = () => applyRuntime.mock.lastCall?.[0]
      await runtime.refreshMission('mission-1')
      runtime.beginEdit(drawingB.id)
      const retiring = runtime.deleteSelectedDrawing()
      runtime.closeDialog()
      runtime.beginEdit(drawingC.id)

      answer(true)
      expect(await retiring).toBe(true)
      expect(state().drawings.map((drawing: Drawing) => drawing.id)).toEqual(['drawing-c'])
      expect(state().selectedDrawingId).toBe(drawingC.id)
      expect(state().dialog?.draft).toMatchObject({ id: drawingC.id })
      expect(state().saving).toBe(false)
    })

    it('an edit that fails after its dialog was closed is reported by name, never in another drawing\'s dialog [DON-406 r6]', async () => {
      const geometry = JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] })
      const drawingB = { ...saved, id: 'drawing-b', name: 'B', geometry_json: geometry }
      const drawingC = { ...saved, id: 'drawing-c', name: 'C', geometry_json: geometry }
      let fail: (error: Error) => void = () => undefined
      const reportFailure = vi.fn()
      const applyRuntime = vi.fn()
      const runtime = await startRuntime({
        drawingStore: {
          listDrawings: vi.fn().mockResolvedValue([drawingB, drawingC]), deleteDrawing: vi.fn(),
          upsertDrawing: vi.fn(() => new Promise<Drawing>((_resolve, reject) => { fail = reject })),
        },
        saveNewDrawing: vi.fn(),
        reportFailure,
        applyRuntime,
      })
      await runtime.refreshMission('mission-1')
      runtime.beginEdit(drawingB.id)
      const saving = runtime.saveDialog().catch(() => undefined)
      runtime.closeDialog()
      runtime.beginEdit(drawingC.id)
      fail(new Error('disk unavailable'))
      await saving

      expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ error: null, saving: false })
      expect(applyRuntime.mock.lastCall?.[0].dialog?.draft).toMatchObject({ id: drawingC.id })
      expect(reportFailure).toHaveBeenCalledTimes(1)
      expect(reportFailure.mock.calls[0]).toEqual([{ key: 'save:drawing-b', missionId: 'mission-1', missionName: null, headline: 'Not saved', subject: 'B', detail: 'The change could not be saved (disk unavailable). Nothing was changed.', message: 'Not saved: "B". The change could not be saved (disk unavailable). Nothing was changed.' }])
    })

    it('each request reports and clears under its own key: one drawing succeeding never clears another\'s failure [DON-406 r7]', async () => {
      const reportFailure = vi.fn()
      const clearFailure = vi.fn()
      const applyRuntime = vi.fn()
      const pending: Array<{ readonly resolve: (drawing: Drawing) => void; readonly reject: (error: Error) => void }> = []
      const keyed = await startRuntime({
        drawingStore: { listDrawings: vi.fn().mockResolvedValue([]), upsertDrawing: vi.fn(), deleteDrawing: vi.fn() },
        saveNewDrawing: vi.fn(() => new Promise<Drawing>((resolve, reject) => { pending.push({ resolve, reject }) })),
        reportFailure, clearFailure, applyRuntime,
      })
      await keyed.refreshMission('mission-1')
      const draw = (name: string) => {
        keyed.setActiveTool('line')
        keyed.appendSketchPoint(-9.744, 51.999)
        keyed.appendSketchPoint(-9.734, 52.009)
        keyed.completeSketch()
        keyed.updateDraft((draft) => ({ ...draft, name }))
      }
      draw('Line A')
      const savingA = keyed.saveDialog().catch(() => undefined)
      keyed.closeDialog()
      draw('Line B')
      const savingB = keyed.saveDialog()
      pending[0].reject(new Error('disk unavailable'))
      await savingA
      pending[1].resolve({ ...saved, id: 'drawing-b', name: 'Line B' })
      await savingB

      const [{ key: keyA, message: messageA }] = reportFailure.mock.calls[0]
      expect(reportFailure).toHaveBeenCalledTimes(1)
      expect(messageA).toBe('Not saved: "Line A". The new drawing could not be saved (disk unavailable). Nothing was changed.')
      // B's success clears B's key only; A's key is never cleared after its failure.
      const clearedAfterFailure = clearFailure.mock.calls.slice(clearFailure.mock.invocationCallOrder.findIndex((order) => order > reportFailure.mock.invocationCallOrder[0])).map(([key]) => key)
      expect(clearedAfterFailure).not.toContain(keyA)
      expect(clearedAfterFailure.length).toBeGreaterThan(0)
    })

    it('a label move that fails while a dialog is saving never touches that dialog: Save stays held and no second save can be sent [DON-406 r7]', async () => {
      const label = { ...saved, id: 'label-1', type: 'text_label' as const, name: 'Command Post',
        geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.7, 52.0] }),
        metadata_json: JSON.stringify({ kind: 'text_label', text: 'Command Post', fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.7, 52.0] }) }
      let failMove: (error: Error) => void = () => undefined
      const answers: Array<(drawing: Drawing) => void> = []
      const saveNewDrawing = vi.fn(() => new Promise<Drawing>((resolve) => { answers.push(resolve) }))
      const reportFailure = vi.fn()
      const applyRuntime = vi.fn()
      const runtime = await startRuntime({
        drawingStore: {
          listDrawings: vi.fn().mockResolvedValue([label]), deleteDrawing: vi.fn(),
          upsertDrawing: vi.fn(() => new Promise<Drawing>((_resolve, reject) => { failMove = reject })),
        },
        saveNewDrawing, reportFailure, applyRuntime,
      })
      const state = () => applyRuntime.mock.lastCall?.[0]
      await runtime.refreshMission('mission-1')
      const moving = runtime.moveTextLabel('label-1', -9.65, 52.05).catch(() => undefined)
      // A move holds nothing: the editor is not "saving".
      expect(state().saving).toBe(false)
      runtime.setActiveTool('line')
      runtime.appendSketchPoint(-9.744, 51.999)
      runtime.appendSketchPoint(-9.734, 52.009)
      runtime.completeSketch()
      runtime.updateDraft((draft) => ({ ...draft, name: 'Only line' }))
      const saving = runtime.saveDialog()

      failMove(new Error('disk unavailable'))
      await moving
      expect(state()).toMatchObject({ saving: true, error: null })
      expect(await runtime.saveDialog()).toBeNull()
      expect(saveNewDrawing).toHaveBeenCalledTimes(1)
      expect(reportFailure).toHaveBeenCalledWith({ key: 'move:label-1', missionId: 'mission-1', missionName: null, headline: 'Not moved', subject: 'Command Post', detail: 'The text label could not be moved (disk unavailable). It is still where it was saved.', message: 'Not moved: "Command Post". The text label could not be moved (disk unavailable). It is still where it was saved.' })

      answers[0]({ ...saved, name: 'Only line' })
      await saving
      expect(state()).toMatchObject({ saving: false, dialog: null })
    })

    it('a second drawing opened while the first is still saving takes edits and can be saved; the first one failing says nothing in it [DON-406 r6]', async () => {
      // Codex review round 6: the second dialog dropped typing and then showed
      // the first drawing's failure and retry instructions.
      const { runtime, saveNewDrawing, answers, drawLine, state } = await withLineDialog()
      const first = runtime.saveDialog().catch((error: unknown) => error)
      // The dialog being saved holds its fields still.
      expect(state().saving).toBe(true)
      runtime.closeDialog()
      drawLine('Second line')
      expect(state().saving).toBe(false)
      expect(state().dialog?.draft).toMatchObject({ name: 'Second line' })

      answers[0].reject(new Error('disk unavailable'))
      await first
      expect(state().error).toBeNull()
      expect(state().dialog?.draft).toMatchObject({ name: 'Second line' })

      const second = runtime.saveDialog()
      expect(saveNewDrawing).toHaveBeenCalledTimes(2)
      expect(saveNewDrawing).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Second line' }))
      answers[1].resolve({ ...saved, id: 'drawing-2', name: 'Second line' })
      await second
      expect(state()).toMatchObject({ dialog: null, saving: false, error: null })
    })

    it('an answer that arrives after the mission changed touches nothing in the open mission; a refusal is still reported, naming drawing and mission [DON-406 r8]', async () => {
      // Codex review round 8: a save refused after its mission was finished returned null and said nothing.
      for (const outcome of ['saved', 'failed'] as const) {
        const answers: Array<{ readonly resolve: (drawing: Drawing) => void; readonly reject: (error: Error) => void }> = []
        const reportFailure = vi.fn()
        const applyRuntime = vi.fn()
        const runtime = await startRuntime({
          drawingStore: { listDrawings: vi.fn().mockResolvedValue([]), upsertDrawing: vi.fn(), deleteDrawing: vi.fn() },
          saveNewDrawing: vi.fn(() => new Promise<Drawing>((resolve, reject) => { answers.push({ resolve, reject }) })),
          reportFailure,
          missionName: (missionId) => missionId === 'mission-1' ? 'Glen Search' : 'Next Mission',
          applyRuntime,
        })
        const state = () => applyRuntime.mock.lastCall?.[0]
        await runtime.refreshMission('mission-1')
        runtime.setActiveTool('line')
        runtime.appendSketchPoint(-9.744, 51.999)
        runtime.appendSketchPoint(-9.734, 52.009)
        runtime.completeSketch()
        runtime.updateDraft((draft) => ({ ...draft, name: 'Track line' }))
        const saving = runtime.saveDialog().then((drawing) => drawing, (error: unknown) => error)
        await runtime.refreshMission('mission-2')
        // Save is usable in the new mission although the old save has not answered.
        expect(state()).toMatchObject({ activeMissionId: 'mission-2', saving: false })
        if (outcome === 'saved') {
          answers[0].resolve(saved)
          expect(await saving).toBeNull()
          expect(reportFailure).not.toHaveBeenCalled()
        } else {
          answers[0].reject(new Error('Mission mission-1 is not the mission that is running, so the new drawing was not saved.'))
          expect(await saving).toBeInstanceOf(Error)
          expect(reportFailure).toHaveBeenCalledWith({
            key: expect.stringMatching(/^new:/u), missionId: 'mission-1', missionName: 'Glen Search',
            headline: 'Not saved', subject: 'Track line',
            detail: 'The new drawing could not be saved (Mission mission-1 is not the mission that is running, so the new drawing was not saved.). Nothing was changed.',
            message: 'Not saved: "Track line". The new drawing could not be saved (Mission mission-1 is not the mission that is running, so the new drawing was not saved.). Nothing was changed.',
          })
        }
        expect(state()).toMatchObject({ activeMissionId: 'mission-2', drawings: [], saving: false, error: null, dialog: null })
      }
    })

    it('a failed edit is cleared from the warnings when that same drawing is later saved, even from a dialog opened again [DON-406 r8]', async () => {
      // Codex review round 8: the warning was keyed to the dialog, so reopening
      // the drawing and saving it left "could not be saved" on screen.
      const geometry = JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] })
      const drawingB = { ...saved, id: 'drawing-b', name: 'B', geometry_json: geometry }
      const answers: Array<{ readonly resolve: (drawing: Drawing) => void; readonly reject: (error: Error) => void }> = []
      const reportFailure = vi.fn()
      const clearFailure = vi.fn()
      const runtime = await startRuntime({
        drawingStore: {
          listDrawings: vi.fn().mockResolvedValue([drawingB]), deleteDrawing: vi.fn(),
          upsertDrawing: vi.fn(() => new Promise<Drawing>((resolve, reject) => { answers.push({ resolve, reject }) })),
        },
        saveNewDrawing: vi.fn(), reportFailure, clearFailure, applyRuntime: vi.fn(),
      })
      await runtime.refreshMission('mission-1')
      runtime.beginEdit(drawingB.id)
      const first = runtime.saveDialog().catch(() => undefined)
      runtime.closeDialog()
      answers[0].reject(new Error("Error invoking remote method 'sartracker:mission-store:upsert-drawing': Error: disk unavailable"))
      await first
      expect(reportFailure.mock.calls[0][0].detail).toContain('(disk unavailable)')
      const failedKey = reportFailure.mock.calls[0][0].key
      clearFailure.mockClear()

      runtime.beginEdit(drawingB.id)
      // Opening it again does not hide the warning: only a save, or Dismiss, does.
      expect(clearFailure).not.toHaveBeenCalledWith(failedKey)
      const second = runtime.saveDialog()
      answers[1].resolve(drawingB)
      await second
      expect(clearFailure).toHaveBeenCalledWith(failedKey)
    })
  })

  it('surfaces blank drawing names without rejecting after the dialog handles the error', async () => {
    const applyRuntime = vi.fn()
    const upsertDrawing = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing,
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(-9.744, 51.999)
    runtime.appendSketchPoint(-9.734, 52.009)
    runtime.completeSketch()

    await expect(runtime.saveDialog()).resolves.toBeNull()

    expect(upsertDrawing).not.toHaveBeenCalled()
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dialog: expect.any(Object),
        saving: false,
        error: 'Drawing name is required.',
      }),
    )
  })

  it('does not swallow persistence RangeErrors as drawing-input validation', async () => {
    const persistenceError = new RangeError('SQLite range failure')
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing: vi.fn().mockRejectedValue(persistenceError),
        deleteDrawing: vi.fn(),
      },
      applyRuntime: vi.fn(),
    })

    await runtime.refreshMission('mission-1')
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(-9.744, 51.999)
    runtime.appendSketchPoint(-9.734, 52.009)
    runtime.completeSketch()
    runtime.updateDraft({
      id: null,
      type: 'line',
      name: 'Track line',
      description: '',
      points: [
        [-9.744, 51.999],
        [-9.734, 52.009],
      ],
    })

    await expect(runtime.saveDialog()).rejects.toBe(persistenceError)
  })

  it('opens range ring dialogs from a clicked center point', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing: vi.fn(),
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')
    runtime.beginDialogAtPoint('range_ring', -9.744, 51.999)

    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dialog: expect.objectContaining({
          draft: expect.objectContaining({
            type: 'range_ring',
            center: [-9.744, 51.999],
          }),
        }),
      }),
    )
  })

  it('rejects an invalid sketch point without retaining unsafe geometry', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing: vi.fn(),
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(Number.NaN, 52)

    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sketch: null,
        dialog: null,
        error: expect.stringContaining('longitude'),
      }),
    )
  })

  it('keeps invalid point-drawing input visible in the dialog instead of throwing', async () => {
    const applyRuntime = vi.fn()
    const upsertDrawing = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([]),
        upsertDrawing,
        deleteDrawing: vi.fn(),
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')
    runtime.beginDialogAtPoint('search_sector', -9.5, 52)
    runtime.updateDraft({
      id: null,
      type: 'search_sector',
      name: 'Unsafe sector input',
      description: '',
      center: [-9.5, 52],
      startBearing: '0',
      endBearing: '361',
      radiusM: '1000',
    })

    await expect(runtime.saveDialog()).resolves.toBeNull()
    expect(upsertDrawing).not.toHaveBeenCalled()
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dialog: expect.any(Object),
        saving: false,
        error: expect.stringContaining('bearing'),
      }),
    )
  })

  it('moves a text label and persists the new anchor via the upsert path', async () => {
    const existingLabel: Drawing = {
      ...createDrawing(),
      id: 'label-1',
      type: 'text_label',
      name: 'Command Post',
      label: 'Command Post',
      color: '#FFCC00',
      display_order: 4,
      geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.7, 52.0] }),
      metadata_json: JSON.stringify({
        kind: 'text_label',
        text: 'Command Post',
        fontSize: 14,
        color: '#FFCC00',
        rotation: 25,
        point: [-9.7, 52.0],
      }),
    }
    const upsertDrawing = vi.fn().mockImplementation(async (input) => ({
      ...existingLabel,
      geometry_json: input.geometry_json,
      metadata_json: input.metadata_json,
    }))
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([existingLabel]),
        upsertDrawing,
        deleteDrawing: vi.fn(),
      },
      applyRuntime: vi.fn(),
    })

    await runtime.refreshMission('mission-1')
    const moved = await runtime.moveTextLabel('label-1', -9.65, 52.05)

    expect(upsertDrawing).toHaveBeenCalledTimes(1)
    const input = upsertDrawing.mock.calls[0]![0]
    expect(input.id).toBe('label-1')
    expect(input.type).toBe('text_label')
    expect(input.display_order).toBe(4)
    // Text/style preserved; only the anchor moved.
    expect(input.name).toBe('Command Post')
    expect(JSON.parse(input.geometry_json)).toEqual({
      type: 'Point',
      coordinates: [-9.65, 52.05],
    })
    expect(JSON.parse(input.metadata_json)).toMatchObject({
      kind: 'text_label',
      text: 'Command Post',
      fontSize: 14,
      color: '#FFCC00',
      rotation: 25,
      point: [-9.65, 52.05],
    })
    expect(moved?.id).toBe('label-1')
  })

  it('ignores text-label moves for non-text-label drawings', async () => {
    const upsertDrawing = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([createDrawing()]),
        upsertDrawing,
        deleteDrawing: vi.fn(),
      },
      applyRuntime: vi.fn(),
    })

    await runtime.refreshMission('mission-1')
    const result = await runtime.moveTextLabel('drawing-1', -9.65, 52.05)

    expect(result).toBeNull()
    expect(upsertDrawing).not.toHaveBeenCalled()
  })

  it('surfaces delete failures and clears the saving state', async () => {
    const applyRuntime = vi.fn()
    const deleteDrawing = vi.fn().mockRejectedValue(new Error('Delete failed.'))
    const runtime = await startDrawingRuntime({
      drawingStore: {
        listDrawings: vi.fn().mockResolvedValue([createDrawing()]),
        upsertDrawing: vi.fn(),
        deleteDrawing,
      },
      applyRuntime,
    })

    await runtime.refreshMission('mission-1')
    runtime.selectDrawing('drawing-1')

    await expect(runtime.deleteSelectedDrawing()).rejects.toThrow('Delete failed.')

    expect(deleteDrawing).toHaveBeenCalledWith('drawing-1')
    expect(applyRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedDrawingId: 'drawing-1',
        saving: true,
        error: null,
      }),
    )
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        selectedDrawingId: 'drawing-1',
        saving: false,
        error: 'Delete failed.',
      }),
    )
  })
})

function createDrawing(): Drawing {
  return {
    id: 'drawing-1',
    mission_id: 'mission-1',
    type: 'search_area',
    name: 'Sector Alpha',
    description: null,
    color: null,
    width: null,
    distance_m: null,
    temporary_measure: null,
    label: null,
    display_order: 1,
    geometry_json: '{}',
    metadata_json: null,
    created_at: '2026-04-09T00:00:00.000Z',
    updated_at: '2026-04-09T00:00:00.000Z',
  }
}
