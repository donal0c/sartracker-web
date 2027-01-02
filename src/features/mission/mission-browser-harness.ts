import { isTauriRuntimeAvailable } from '../../lib/tauri-runtime'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'

type BrowserHarnessContext = {
  readonly search: string
  readonly dev: boolean
  readonly tauriAvailable: boolean
  readonly electronAvailable: boolean
}

/**
 * Evaluates whether a browser harness should run for a concrete runtime
 * context. Hosted browser builds may opt in with `?missionHarness=1`; packaged
 * desktop runtimes must never be forced into the harness by a query string.
 */
export function shouldEnableMissionBrowserHarnessForContext(
  context: BrowserHarnessContext,
): boolean {
  if (new URLSearchParams(context.search).get('missionHarness') !== '1') {
    return false
  }

  return context.dev || (!context.tauriAvailable && !context.electronAvailable)
}

/**
 * Returns whether the browser mission harness should be enabled for validation.
 */
export function shouldEnableMissionBrowserHarness(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  return shouldEnableMissionBrowserHarnessForContext({
    search: window.location.search,
    dev: import.meta.env.DEV,
    tauriAvailable: isTauriRuntimeAvailable(),
    electronAvailable: isElectronRuntimeAvailable(),
  })
}
