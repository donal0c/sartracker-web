import { create } from 'zustand'

import type { Drawing } from '../../infrastructure/mission-store/tauri-mission-store'
import type {
  DrawingDialogState,
  DrawingSketchState,
  DrawingTool,
} from './drawing-types'
import type { DrawingRuntimeController } from './start-drawing-runtime'

export type DrawingRuntimeState = {
  readonly activeMissionId: string | null
  readonly drawings: readonly Drawing[]
  readonly loading: boolean
  readonly saving: boolean
  readonly error: string | null
  /** Why the open mission's saved drawings are missing; stays until they load or the mission changes [DON-493]. */
  readonly loadError: string | null
  readonly activeTool: DrawingTool
  readonly sketch: DrawingSketchState
  readonly dialog: DrawingDialogState | null
  readonly selectedDrawingId: string | null
}

type DrawingStoreState = DrawingRuntimeState & {
  readonly controller: DrawingRuntimeController | null
  readonly applyRuntime: (runtime: DrawingRuntimeState) => void
  readonly applyController: (controller: DrawingRuntimeController) => void
}

const EMPTY_DRAWING_RUNTIME: DrawingRuntimeState = {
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
}

export const useDrawingStore = create<DrawingStoreState>((set) => ({
  ...EMPTY_DRAWING_RUNTIME,
  controller: null,
  applyRuntime: (runtime) => set(runtime),
  applyController: (controller) => set({ controller }),
}))

export function applyDrawingRuntime(runtime: DrawingRuntimeState): void {
  useDrawingStore.setState(runtime)
}

export function applyDrawingController(controller: DrawingRuntimeController): void {
  useDrawingStore.setState({ controller })
}
