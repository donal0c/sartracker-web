import type { OfficialMapImportProgress } from '../../types/electron-bridge'

export type MapSetupProgress = OfficialMapImportProgress | { phase: 'choose'; completed: 0; total: null }

/** Report measured bytes or accepted tiles. The native integrity check has no percentage. */
export function MapImportProgress({ progress, cancel }: {
  readonly progress: MapSetupProgress
  readonly cancel: () => void
}) {
  const { phase, completed, total } = progress
  const label = phase === 'prepare' ? 'Preparing all supplied detail' :
    phase === 'source' ? 'Reading the original map' :
    phase === 'copy' ? 'Copying Discovery' : 'Checking file contents'
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-stone-100">
      <span data-testid="official-map-import-progress">
        {phase === 'choose' ? 'Choose a Discovery map file…' :
          phase === 'preview' ? 'Checking map position and colours…' :
          phase === 'integrity' ? 'Checking map database…' :
          phase === 'tiles' ? `Checked ${completed.toLocaleString()} tiles` :
          total ? `${label} · ${Math.floor(completed / total * 100)}%` : `${label}…`}
      </span>
      <button className="sar-button px-3 py-2" type="button" onClick={cancel}
        data-testid="cancel-official-map-package">Cancel import</button>
    </div>
  )
}
