// @vitest-environment jsdom
import { act, memo, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePublishMapOverlayHeight } from '../../src/components/map-overlay-space'

const VARIABLE = '--test-height'
let height = 40
let observers: { callback: () => void, live: boolean }[] = []

function Overlay({ shown, tick }: { readonly shown: boolean, readonly tick: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const overlayRef = usePublishMapOverlayHeight(ref, VARIABLE)
  return shown ? <div data-testid="overlay" data-tick={tick} ref={overlayRef} /> : null
}

let moveToCard: (card: HTMLElement | null) => void = () => undefined

/** Moves its overlay between the map and the mission card by itself, as the real placement does. */
const Placement = memo(function Placement({ overlayRef }: { readonly overlayRef: Ref<HTMLDivElement> }) {
  const [card, setCard] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => { moveToCard = setCard }, [])
  const overlay = <div data-testid="overlay" ref={overlayRef} />
  return card === null ? overlay : createPortal(overlay, card)
})

function MovingOverlay({ onRender }: { readonly onRender: () => void }) {
  onRender()
  const ref = useRef<HTMLDivElement>(null)
  return <Placement overlayRef={usePublishMapOverlayHeight(ref, VARIABLE)} />
}

describe('publishing an overlay height', () => {
  let host: HTMLDivElement
  let root: Root
  let measured: ReturnType<typeof vi.spyOn>
  let written: ReturnType<typeof vi.spyOn>
  const render = (shown: boolean, tick: number) => act(() => root.render(<Overlay shown={shown} tick={tick} />))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    height = 40
    observers = []
    vi.stubGlobal('ResizeObserver', class {
      private readonly entry: { callback: () => void, live: boolean }
      constructor(callback: () => void) { this.entry = { callback, live: true }; observers.push(this.entry) }
      observe() {}
      disconnect() { this.entry.live = false }
    })
    measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    written = vi.spyOn(host.style, 'setProperty')
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('measures once and keeps one observer through repeated renders, as the pointer moving over the map causes', () => {
    for (let tick = 0; tick < 50; tick++) render(true, tick)
    expect(observers).toHaveLength(1)
    expect(measured).toHaveBeenCalledTimes(1)
    expect(written).toHaveBeenCalledTimes(1)
    expect(host.style.getPropertyValue(VARIABLE)).toBe('40px')
  })

  it('writes only a changed height', () => {
    render(true, 0)
    observers[0]!.callback()
    expect(written).toHaveBeenCalledTimes(1)
    height = 64
    observers[0]!.callback()
    expect(written).toHaveBeenCalledTimes(2)
    expect(host.style.getPropertyValue(VARIABLE)).toBe('64px')
  })

  it('withdraws the height when the overlay goes and publishes again when it returns', () => {
    render(true, 0)
    render(false, 1)
    expect(host.style.getPropertyValue(VARIABLE)).toBe('')
    expect(observers.filter((observer) => observer.live)).toHaveLength(0)
    render(true, 2)
    expect(host.style.getPropertyValue(VARIABLE)).toBe('40px')
    expect(observers.filter((observer) => observer.live)).toHaveLength(1)
    act(() => root.render(null))
    expect(host.style.getPropertyValue(VARIABLE)).toBe('')
    expect(observers.filter((observer) => observer.live)).toHaveLength(0)
  })

  it('follows an overlay that moves to the card and back while its owner does not render', () => {
    const card = document.createElement('div')
    const ownerRendered = vi.fn()
    act(() => root.render(<MovingOverlay onRender={ownerRendered} />))
    expect(host.style.getPropertyValue(VARIABLE)).toBe('40px')
    for (const returnedHeight of [64, 90]) {
      act(() => moveToCard(card))
      expect(card.querySelector('[data-testid="overlay"]')).not.toBeNull()
      expect(host.style.getPropertyValue(VARIABLE)).toBe('')
      expect(card.style.getPropertyValue(VARIABLE)).toBe('40px')
      height = returnedHeight
      act(() => moveToCard(null))
      expect(host.style.getPropertyValue(VARIABLE)).toBe(`${returnedHeight}px`)
      expect(card.style.getPropertyValue(VARIABLE)).toBe('')
      expect(observers.filter((observer) => observer.live)).toHaveLength(1)
      height = 40
    }
    expect(ownerRendered).toHaveBeenCalledTimes(1)
  })
})
