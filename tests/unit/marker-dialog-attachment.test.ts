import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MarkerDialog } from '../../src/components/marker-dialog'
import { useMarkerStore } from '../../src/features/markers/marker-store'
import { createMarkerDialogRuntime } from './marker-dialog-runtime-fixture'

const original = { storedPath: '/profile/mission/evidence.png', fileName: 'evidence.png' }
const replacement = { storedPath: '/profile/mission/replacement.png', fileName: 'replacement.png' }

describe('saved marker attachment in the editor [DON-394]', () => {
  const cleanup: Array<() => void> = []

  afterEach(() => {
    cleanup.splice(0).forEach((close) => close())
    useMarkerStore.setState(useMarkerStore.getInitialState())
  })

  it('offers Open attachment once saved, reports failures and never saves to open', async () => {
    const openSaved = vi.fn<(missionId: string, markerId: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('The saved attachment file is missing from this laptop.'))
      .mockResolvedValue(undefined)
    const runtime = await createMarkerDialogRuntime({
      ingest: vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(replacement),
      openSaved,
    })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanup.push(() => {
      act(() => root.unmount())
      host.remove()
    })

    act(() => {
      root.render(React.createElement(MarkerDialog))
      runtime.controller.beginCreateAt(52.179337, -9.464944, 'clue')
      runtime.controller.updateDraft({ name: 'Synthetic clue' })
    })
    await act(async () => runtime.controller.attachEvidence(new File(['synthetic'], original.fileName)))
    const openButton = () => host.querySelector<HTMLButtonElement>('[data-testid="marker-open-attachment-btn"]')
    expect(openButton()).toBeNull()
    await act(async () => { await runtime.controller.saveDraft() })

    act(() => runtime.controller.beginEdit('marker-1'))
    expect(host.querySelector('[data-testid="marker-attachment-summary"]')?.textContent).toBe('evidence.png')
    const button = openButton()
    expect(button?.textContent?.trim()).toBe('Open attachment')
    await act(async () => button!.click())

    expect(openSaved).toHaveBeenCalledWith('mission-1', 'marker-1')
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/saved attachment file is missing/i)
    await act(async () => button!.click())
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/sent to the photo viewer/i)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(runtime.upsertMarker).toHaveBeenCalledOnce()

    await act(async () => runtime.controller.attachEvidence(new File(['synthetic'], replacement.fileName)))
    expect(host.querySelector('[data-testid="marker-attachment-summary"]')?.textContent).toBe('replacement.png')
    expect(openButton()).toBeNull()
    expect(runtime.upsertMarker).toHaveBeenCalledOnce()
  })

  it('ignores a viewer response after the operator starts changing the attachment', async () => {
    let confirmHandoff: () => void = () => undefined
    const handoff = new Promise<void>((resolve) => { confirmHandoff = resolve })
    const runtime = await createMarkerDialogRuntime({
      ingest: vi.fn().mockResolvedValueOnce(original).mockRejectedValueOnce(new Error('Could not save replacement photo.')),
      openSaved: vi.fn(() => handoff),
    })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanup.push(() => {
      act(() => root.unmount())
      host.remove()
    })
    act(() => {
      root.render(React.createElement(MarkerDialog))
      runtime.controller.beginCreateAt(52.179337, -9.464944, 'clue')
      runtime.controller.updateDraft({ name: 'Synthetic clue' })
    })
    await act(async () => runtime.controller.attachEvidence(new File(['synthetic'], original.fileName)))
    await act(async () => { await runtime.controller.saveDraft() })
    act(() => runtime.controller.beginEdit('marker-1'))
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="marker-open-attachment-btn"]')!.click())
    const input = host.querySelector<HTMLInputElement>('[data-testid="marker-attachment-input"]')!
    Object.defineProperty(input, 'files', { value: [new File(['replacement'], replacement.fileName)] })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => confirmHandoff())

    expect(host.textContent).toContain('Could not save replacement photo.')
    expect(host.textContent).toContain(original.fileName)
    expect(host.textContent).not.toContain('Attachment sent to the photo viewer.')
  })
})
