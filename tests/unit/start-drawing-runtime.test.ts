import { describe, expect, it, vi } from 'vitest'

import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { startDrawingRuntime } from '../../src/features/drawings/start-drawing-runtime'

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
      activeTool: 'select',
      sketch: null,
      dialog: null,
      selectedDrawingId: null,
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

  it('saves a new drawing only once its layer is shown; if it cannot be, nothing is saved and the details are kept [DON-406 r4]', async () => {
    const upsertDrawing = vi.fn().mockResolvedValue({ ...createDrawing(), type: 'line', name: 'Track line' })
    let answer: (refusal: string | null) => void = () => undefined
    const ensureLayerShown = vi.fn(() => new Promise<string | null>((resolve) => { answer = resolve }))
    const applyRuntime = vi.fn()
    const runtime = await startDrawingRuntime({
      drawingStore: { listDrawings: vi.fn().mockResolvedValue([]), upsertDrawing, deleteDrawing: vi.fn() },
      applyRuntime,
      ensureLayerShown,
    })
    await runtime.refreshMission('mission-1')
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(-9.744, 51.999)
    runtime.appendSketchPoint(-9.734, 52.009)
    runtime.completeSketch()
    runtime.updateDraft((draft) => ({ ...draft, name: 'Track line' }))

    // Held: the drawing waits for its layer and is not saved yet.
    const first = runtime.saveDialog()
    await Promise.resolve()
    expect(ensureLayerShown).toHaveBeenCalledWith('line')
    expect(upsertDrawing).not.toHaveBeenCalled()

    // The layer could not be shown: nothing saved, the tool is off, the details stay for another try.
    answer('Lines could not be shown on the map (disk unavailable)')
    expect(await first).toBeNull()
    expect(upsertDrawing).not.toHaveBeenCalled()
    const refused = applyRuntime.mock.lastCall?.[0]
    expect(refused.activeTool).toBe('select')
    expect(refused.saving).toBe(false)
    expect(refused.dialog?.draft).toMatchObject({ type: 'line', name: 'Track line' })
    expect(refused.error).toMatch(/not saved.*Lines could not be shown.*disk unavailable.*Save again/iu)

    // Save again once the layer can be shown.
    const second = runtime.saveDialog()
    answer(null)
    await second
    expect(upsertDrawing).toHaveBeenCalledTimes(1)
    expect(applyRuntime.mock.lastCall?.[0].dialog).toBeNull()
  })

  it('does not check the layer when an existing drawing is edited', async () => {
    const drawing = { ...createDrawing(), type: 'line' as const, name: 'Track line', geometry_json: JSON.stringify({ type: 'LineString', coordinates: [[-9.744, 51.999], [-9.734, 52.009]] }) }
    const upsertDrawing = vi.fn().mockResolvedValue(drawing)
    const ensureLayerShown = vi.fn().mockResolvedValue('should not be asked')
    const runtime = await startDrawingRuntime({
      drawingStore: { listDrawings: vi.fn().mockResolvedValue([drawing]), upsertDrawing, deleteDrawing: vi.fn() },
      applyRuntime: vi.fn(),
      ensureLayerShown,
    })
    await runtime.refreshMission('mission-1')
    runtime.beginEdit(drawing.id)
    await runtime.saveDialog()
    expect(ensureLayerShown).not.toHaveBeenCalled()
    expect(upsertDrawing).toHaveBeenCalledTimes(1)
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
