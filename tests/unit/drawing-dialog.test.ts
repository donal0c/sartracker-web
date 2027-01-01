import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { createDraftFromDrawing } from '../../src/features/drawings/drawing-builders'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'
import type {
  BearingLineDrawingDraft,
  LineDrawingDraft,
  RangeRingDrawingDraft,
  SearchAreaDrawingDraft,
  SearchSectorDrawingDraft,
  TextLabelDrawingDraft,
} from '../../src/features/drawings/drawing-types'

/**
 * DON-72: operator-facing Line and Search Area dialogs must not show a
 * "Vertices" readout — coordinators do not need that value.
 */

const LINE_DRAFT: LineDrawingDraft = {
  id: null,
  type: 'line',
  name: 'Test Line',
  description: '',
  observationDate: '2026-12-04',
  points: [
    [-9.7, 52.0],
    [-9.69, 52.01],
    [-9.68, 52.02],
  ],
}

const SEARCH_AREA_DRAFT: SearchAreaDrawingDraft = {
  id: null,
  type: 'search_area',
  name: 'Test Area',
  description: '',
  points: [
    [-9.7, 52.0],
    [-9.69, 52.0],
    [-9.69, 52.01],
  ],
  team: '',
  status: 'Planned',
  poaPercent: '',
  labelFontSize: '12',
  fillColor: '#F59E0B',
  showLabel: true,
  terrain: '',
  notes: '',
}

const RANGE_RING_DRAFT: RangeRingDrawingDraft = {
  id: null,
  type: 'range_ring',
  name: '',
  description: '',
  center: [-9.7, 52],
  mode: 'manual',
  manualRadiusM: '',
  manualRingCount: '3',
  lpbCategory: 'hiker',
}

const SEARCH_SECTOR_DRAFT: SearchSectorDrawingDraft = {
  id: null,
  type: 'search_sector',
  name: '',
  description: '',
  center: [-9.7, 52],
  startBearing: '0',
  endBearing: '90',
  radiusM: '1000',
}

const BEARING_LINE_DRAFT: BearingLineDrawingDraft = {
  id: null,
  type: 'bearing_line',
  name: '',
  description: '',
  origin: [-9.7, 52],
  inputBearingType: 'true',
  inputBearing: '361',
  distanceM: '1000',
  observationDate: '2026-12-04',
}

const TEXT_LABEL_DRAFT: TextLabelDrawingDraft = {
  id: null,
  type: 'text_label',
  text: 'Landing Zone',
  fontSize: '12',
  color: '#FAFAF9',
  rotation: '0',
  point: [-9.7, 52],
}

const RETAINED_BEARING: Drawing = {
  id: 'legacy', mission_id: 'mission', type: 'bearing_line', name: 'Legacy', description: null,
  color: null, width: null, distance_m: null, temporary_measure: null, display_order: 0,
  label: 'Recorded 90°M', geometry_json: '{"type":"LineString","coordinates":[[-9.7,52],[-9.69,52]]}',
  metadata_json: '{"kind":"bearing_line","origin":[-9.7,52],"inputBearingType":"magnetic","inputBearing":90,"trueBearing":94.5}',
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
}

describe('DrawingDialog vertices readout', () => {
  let host: HTMLDivElement | null = null
  let root: Root | null = null

  beforeEach(() => {
    useDrawingStore.setState({
      controller: {
        closeDialog: vi.fn(),
        updateDraft: vi.fn(),
        saveDialog: vi.fn(),
        deleteSelectedDrawing: vi.fn(),
      } as never,
      saving: false,
      error: null,
    })
  })

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    vi.clearAllMocks()
    useDrawingStore.setState(useDrawingStore.getInitialState())
  })

  it.each([[1000, '1.00 km'], [null, 'Unavailable']] as const)('shows the recorded distance (%s) during line edits', async (distance_m, text) => {
    const original: Drawing = { ...RETAINED_BEARING, type: 'line', distance_m, metadata_json: null }
    useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: createDraftFromDrawing(original) } })
    await renderDialog()
    expect(document.querySelector('[data-testid="drawing-line-distance-readout"]')?.textContent).toContain(text)
  })

  it.each(['range_ring', 'search_sector'] as const)('explains why a %s without a centre cannot be redrawn', async (type) => {
    const original = { ...RETAINED_BEARING, type, metadata_json: null }
    useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: createDraftFromDrawing(original) } })
    await renderDialog()
    expect(document.body.textContent).toContain('The original centre is unavailable')
    expect(document.querySelector('[data-testid="drawing-save-btn"]')?.hasAttribute('disabled')).toBe(false)
  })

  it.each([
    { kind: 'search_sector', startBearing: 0, endBearing: 90 },
    { kind: 'range_ring', mode: 'manual' },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'unknown' },
  ] as const)('hides unusable stored shape fields (%j)', async (metadata) => {
    const original = { ...RETAINED_BEARING, type: metadata.kind, metadata_json: JSON.stringify({ ...metadata, center: [-9, 52] }) }
    useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: createDraftFromDrawing(original) } })
    await renderDialog()
    expect(document.body.textContent).toContain('The saved shape settings cannot be used')
    expect(document.body.textContent).not.toContain('original centre is unavailable')
    expect(document.body.textContent).not.toMatch(/Radius|Ring Template|LPB Distances/)
    expect(document.querySelector('[data-testid="drawing-save-btn"]')?.hasAttribute('disabled')).toBe(false)
  })

  it('does not render a Vertices readout for line drawings', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: LINE_DRAFT } })
    await renderDialog()

    expect(document.body.textContent).not.toContain('Vertices')
    // The useful readouts remain.
    expect(document.querySelector('[data-testid="drawing-line-distance-readout"]')).not.toBeNull()
  })

  it('holds its fields still while its save is in flight, keeps Cancel usable, and shows a failure beside Save [DON-406 r6]', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: SEARCH_AREA_DRAFT }, saving: true })
    await renderDialog()
    const fields = document.querySelector<HTMLFieldSetElement>('[data-testid="drawing-dialog-fields"]')
    expect(fields?.disabled).toBe(true)
    expect(fields?.querySelector('[data-testid="drawing-name-input"]')).not.toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-testid="drawing-save-btn"]')?.disabled).toBe(true)
    const cancel = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')
    expect(cancel?.disabled).toBe(false)
    expect(fields?.contains(cancel ?? null)).toBe(false)

    act(() => useDrawingStore.setState({ saving: false, error: 'Not saved (disk unavailable).' }))
    expect(fields?.disabled).toBe(false)
    const message = document.querySelector('[data-testid="drawing-dialog-error"]')
    expect(message?.textContent).toBe('Not saved (disk unavailable).')
    expect(fields?.contains(message)).toBe(false)
  })

  it('does not render a Vertices readout for search area drawings', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: SEARCH_AREA_DRAFT } })
    await renderDialog()

    expect(document.body.textContent).not.toContain('Vertices')
  })

  it('preserves search sector details when the radius control is used', async () => {
    const updateDraft = vi.fn(
      (
        nextDraft:
          | SearchSectorDrawingDraft
          | ((current: SearchSectorDrawingDraft) => SearchSectorDrawingDraft),
      ) => {
      const current = useDrawingStore.getState().dialog?.draft
      if (current === undefined || current.type !== 'search_sector') {
        throw new Error('Expected active search-sector draft.')
      }
      const resolvedDraft =
        typeof nextDraft === 'function' ? nextDraft(current) : nextDraft
      useDrawingStore.setState({
        dialog: {
          mode: 'create',
          draft: resolvedDraft,
        },
      })
    },
    )
    useDrawingStore.setState({
      controller: {
        closeDialog: vi.fn(),
        updateDraft,
        saveDialog: vi.fn(),
        deleteSelectedDrawing: vi.fn(),
      } as never,
      dialog: { mode: 'create', draft: SEARCH_SECTOR_DRAFT },
    })
    await renderDialog()

    setInputValue('[data-testid="drawing-name-input"]', 'Sector North')
    setInputValue('[data-testid="drawing-sector-start-input"]', '350')
    setInputValue('[data-testid="drawing-sector-end-input"]', '20')
    setInputValue('[data-testid="drawing-sector-radius-input"]', '1500')

    expect(getInput('[data-testid="drawing-name-input"]').value).toBe('Sector North')
    expect(getInput('[data-testid="drawing-sector-start-input"]').value).toBe('350')
    expect(getInput('[data-testid="drawing-sector-end-input"]').value).toBe('20')
    expect(getInput('[data-testid="drawing-sector-radius-input"]').value).toBe('1500')
  })

  it('simplifies Text Label details by hiding derived anchor and rotation controls', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: TEXT_LABEL_DRAFT } })
    await renderDialog()

    expect(document.body.textContent).not.toContain('Anchor')
    expect(document.body.textContent).not.toContain('Rotation')
    expect(document.querySelector('[data-testid="drawing-text-label-rotation-input"]')).toBeNull()
    expect(document.querySelector('[data-testid="drawing-text-label-text-input"]')).not.toBeNull()
  })

  it('shows required range-ring fields without derived centre and mode readouts', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: RANGE_RING_DRAFT } })
    await renderDialog()

    expect(document.body.textContent).not.toContain('Centre')
    expect(document.body.textContent).not.toContain('Mode')
    expect(document.querySelector('[data-testid="drawing-name-required"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-range-ring-radius-required"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-range-ring-count-input"]')?.getAttribute('max')).toBe('64')
  })

  it('shows required search-sector name and replaces centre readout with Irish Grid coordinates', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: SEARCH_SECTOR_DRAFT } })
    await renderDialog()

    expect(document.body.textContent).not.toContain('Centre')
    expect(document.body.textContent).not.toContain('RadiusNot set')
    expect(document.querySelector('[data-testid="drawing-name-required"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-sector-grid-readout"]')?.textContent).toContain(
      'Irish Grid',
    )
  })

  it('does not preview an out-of-range bearing as a plausible conversion', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: BEARING_LINE_DRAFT } })
    await renderDialog()

    const conversion = document.querySelector('[data-testid="drawing-bearing-conversion"]')
    expect(conversion?.textContent).toContain('Enter 0°–360°')
    expect(conversion?.textContent).not.toContain('True 361.0°')
  })

  it('does not preview a blank bearing as a plausible zero conversion', async () => {
    useDrawingStore.setState({
      dialog: { mode: 'create', draft: { ...BEARING_LINE_DRAFT, inputBearing: '' } },
    })
    await renderDialog()

    const conversion = document.querySelector('[data-testid="drawing-bearing-conversion"]')
    expect(conversion?.textContent).toContain('Enter 0°–360°')
    expect(conversion?.textContent).not.toContain('True 0.0°')
  })

  it.each([
    ['missing distance', RETAINED_BEARING.metadata_json, 'Review plotted line'],
    ['unknown origin', null, 'Bearing source unknown'],
  ])('allows descriptive edits with %s when bearing inputs are unchanged', async (_case, metadata, warning) => {
    const original = { ...RETAINED_BEARING, metadata_json: metadata }
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'bearing_line') throw new Error('Expected bearing line')
    useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: { ...draft, name: 'Renamed' } } })
    await renderDialog()

    expect(document.querySelector('[data-testid="drawing-bearing-warning"]')?.textContent).toContain(warning)
    const save = document.querySelector<HTMLButtonElement>('[data-testid="drawing-save-btn"]')
    expect(save?.disabled).toBe(false)
    act(() => save?.click())
    expect(useDrawingStore.getState().controller?.saveDialog).toHaveBeenCalledOnce()

    act(() => useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: { ...draft, inputBearing: '20' } } }))
    expect(save?.disabled).toBe(true)
  })

  it.each([{ inputBearing: '' }, { inputBearing: '361' }, { distanceM: '' }, { distanceM: '0' }])(
    'keeps Save disabled for invalid new bearing inputs %j',
    async (fields) => {
      useDrawingStore.setState({ dialog: { mode: 'create',
        draft: { ...BEARING_LINE_DRAFT, name: 'New bearing', inputBearing: '90', ...fields },
      } })
      await renderDialog()
      expect(document.querySelector<HTMLButtonElement>('[data-testid="drawing-save-btn"]')?.disabled).toBe(true)
    },
  )

  it.each(['line', 'bearing_line'])('does not display provenance from unusable %s metadata on an unknown-source drawing', async (kind) => {
    const original = { ...RETAINED_BEARING, metadata_json: JSON.stringify({
      kind, inputBearing: 90, inputBearingType: 'magnetic',
      declination: { model: 'WMM2025', observationDate: '2026-12-04', degreesEast: -2.162 },
    }) }
    useDrawingStore.setState({ dialog: { mode: 'edit', original, draft: createDraftFromDrawing(original) } })
    await renderDialog()
    expect(document.querySelector('[data-testid="drawing-bearing-warning"]')?.textContent).toContain('Bearing source unknown')
    expect(document.querySelector('[data-testid="drawing-dialog"]')?.textContent).not.toContain('WMM2025')
  })

  it.each(['true', 'magnetic'] as const)('shows a 360° %s entry as north while retaining the input', async (inputBearingType) => {
    useDrawingStore.setState({ dialog: { mode: 'create',
      draft: { ...BEARING_LINE_DRAFT, name: 'North', inputBearingType, inputBearing: '360' },
    } })
    await renderDialog()
    const text = document.querySelector('[data-testid="drawing-bearing-conversion"]')?.textContent
    expect(text).toContain(inputBearingType === 'true' ? 'True 0.0°' : 'Magnetic 0.0°')
    expect(getInput('[data-testid="drawing-bearing-input"]').value).toBe('360')
  })

  it('lets search-area labels be hidden from the map at creation time', async () => {
    useDrawingStore.setState({ dialog: { mode: 'create', draft: SEARCH_AREA_DRAFT } })
    await renderDialog()

    await act(async () => { await import('../../src/components/search-area-section') })
    const checkbox = document.querySelector('[data-testid="drawing-search-area-show-label-input"]')
    expect(checkbox).toBeInstanceOf(HTMLInputElement)
    expect((checkbox as HTMLInputElement).checked).toBe(true)
  })

  it('disables Save for a search area with a blank required name', async () => {
    useDrawingStore.setState({
      dialog: {
        mode: 'create',
        draft: { ...SEARCH_AREA_DRAFT, name: '   ' },
      },
    })
    await renderDialog()

    const saveButton = document.querySelector('[data-testid="drawing-save-btn"]')
    expect(saveButton).toBeInstanceOf(HTMLButtonElement)
    expect((saveButton as HTMLButtonElement).disabled).toBe(true)
  })

  it('states that drawing retirement preserves revisions and audit evidence', async () => {
    useDrawingStore.setState({
      dialog: { mode: 'edit', draft: { ...LINE_DRAFT, id: 'drawing-1' } },
    })
    await renderDialog()
    const retire = document.querySelector('[data-testid="drawing-delete-btn"]')
    expect(retire?.textContent).toContain('Retire')
    act(() => (retire as HTMLElement).click())

    const confirmation = document.querySelector('[data-testid="drawing-delete-confirmation"]')
    expect(confirmation?.textContent).toMatch(/Retire this drawing/i)
    expect(confirmation?.textContent).toMatch(/revisions and audit evidence.*retained/i)
  })

  it.each([true, false])('resets retire confirmation for another drawing (close first: %s) [DON-348 M-73]', async (closeFirst) => {
    useDrawingStore.setState({ dialog: { mode: 'edit', draft: { ...LINE_DRAFT, id: 'drawing-1' } } })
    await renderDialog()
    act(() => (document.querySelector('[data-testid="drawing-delete-btn"]') as HTMLButtonElement).click())
    expect(document.querySelector('[data-testid="drawing-delete-confirmation"]')).not.toBeNull()

    if (closeFirst) act(() => useDrawingStore.setState({ dialog: null }))
    act(() => useDrawingStore.setState({ dialog: { mode: 'edit', draft: { ...LINE_DRAFT, id: 'drawing-2' } } }))

    expect(document.querySelector('[data-testid="drawing-delete-confirmation"]')).toBeNull()
    expect(document.querySelector('[data-testid="drawing-delete-btn"]')).not.toBeNull()
  })

  async function renderDialog(): Promise<void> {
    const { DrawingDialog } = await import('../../src/components/drawing-dialog')
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(React.createElement(DrawingDialog))
    })
  }
})

function setInputValue(selector: string, value: string): void {
  const input = getInput(selector)
  act(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function getInput(selector: string): HTMLInputElement {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`Expected ${selector} to be an input.`)
  }

  return element
}
