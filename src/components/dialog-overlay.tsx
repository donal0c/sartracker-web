import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'

import { focusFirstElement, restoreFocus, trapTabKey } from '../lib/focus-management'

type DialogOverlayProps = {
  /** Whether the dialog is mounted. */
  readonly open: boolean
  /** Stable id for the visible dialog heading. */
  readonly labelledBy: string
  /** Optional stable id for the dialog's visible consequence description. */
  readonly describedBy?: string
  /** Called when Escape or the backdrop requests dismissal. */
  readonly onClose: () => void
  /** Optional Escape policy; other dismissal requests still use onClose. */
  readonly onEscape?: () => void
  /** Test id for the root overlay. */
  readonly testId: string
  /** Panel width classes. */
  readonly panelClassName?: string
  /** Overlay stack class for dialogs opened from inside another modal workspace. */
  readonly overlayClassName?: string
  /** Leave the map centre visible while the operator checks a position. */
  readonly mapPreview?: boolean
  /** Dialog content. */
  readonly children: ReactNode
}

/**
 * Shared centered dialog shell with labelled semantics, focus trap, Escape close,
 * and focus return to the opener.
 */
export function DialogOverlay({
  open,
  labelledBy,
  describedBy,
  onClose,
  onEscape,
  testId,
  panelClassName = 'max-w-3xl',
  overlayClassName = 'z-40',
  mapPreview = false,
  children,
}: DialogOverlayProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<Element | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      return
    }

    returnFocusRef.current = document.activeElement
    const panel = panelRef.current
    if (panel === null) {
      return
    }

    // Own keyboard input as soon as the dialog is committed. Deferring focus to
    // a frame leaves a visible dialog unable to receive an immediate Escape.
    focusFirstElement(panel)
    return () => {
      restoreFocus(returnFocusRef.current)
      returnFocusRef.current = null
    }
  }, [open])

  // Panning can move keyboard focus to the canvas. Keep Escape and Tab usable
  // there, and leave all actions except navigation inside this panel.
  useLayoutEffect(() => {
    if (!open || !mapPreview) return
    const panel = panelRef.current
    const outsidePanel = (event: Event) => event.target instanceof Element && !panel?.contains(event.target)
    const guard = (event: Event) => {
      if (!outsidePanel(event)) return
      if (event.type === 'click' && event.target instanceof Element &&
        event.target.closest('.leaflet-interactive, .leaflet-marker-icon')) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (event.target instanceof Element && event.target.closest(
        '.maplibregl-canvas, .maplibregl-ctrl-zoom-in, .maplibregl-ctrl-zoom-out, .leaflet-container',
      )) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const keyboard = (event: KeyboardEvent) => {
      if (!outsidePanel(event) || (event.key !== 'Escape' && event.key !== 'Tab')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') onClose()
      else if (panel) focusFirstElement(panel)
    }
    const events = ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu']
    for (const type of events) window.addEventListener(type, guard, true)
    window.addEventListener('keydown', keyboard, true)
    return () => {
      for (const type of events) window.removeEventListener(type, guard, true)
      window.removeEventListener('keydown', keyboard, true)
    }
  }, [open, mapPreview, onClose])

  if (!open) {
    return null
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      event.nativeEvent.stopImmediatePropagation()
      if (onEscape !== undefined) onEscape()
      else onClose()
      return
    }

    if (panelRef.current !== null) {
      trapTabKey(event.nativeEvent, panelRef.current)
    }
  }

  return (
    <div
      className={`fixed inset-0 flex justify-center px-4 ${mapPreview ? 'pointer-events-none items-end py-3' : 'items-center bg-stone-950/82 py-8 backdrop-blur-[2px]'} ${overlayClassName}`}
      data-testid={testId}
    >
      {!mapPreview && <button
        aria-label="Close dialog"
        className="absolute inset-0"
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />}
      <div
        aria-describedby={describedBy}
        aria-labelledby={labelledBy}
        aria-modal={!mapPreview}
        className={`sar-panel relative w-full p-6 ${mapPreview ? 'pointer-events-auto' : ''} ${panelClassName}`}
        data-map-interaction-boundary="true"
        onKeyDown={handleKeyDown}
        ref={panelRef}
        role="dialog"
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  )
}
