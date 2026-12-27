import type { DiscoveryPreview } from '../../types/electron-bridge'

/** Round up small estimates so even a small regional purchase has a visible cost. */
function size(bytes: number) {
  return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + ' GiB' : Math.ceil(bytes / 1024 ** 2) + ' MiB'
}

/** Compare both outer limits in one local equirectangular view. No imagery is fetched. */
function Outlines({ preview }: { readonly preview: DiscoveryPreview }) {
  const { bounds, currentBounds, outline } = preview
  const [west, south, east, north] = currentBounds ?? bounds
  const left = Math.min(west, bounds[0])
  const top = Math.max(north, bounds[3])
  const width = (Math.max(east, bounds[2]) - left) * 0.6
  const height = top - Math.min(south, bounds[1])
  const factor = Math.min(196 / width, 108 / height)
  const point = ([x, y]: readonly [number, number]) =>
    [106 + ((x - left) * 0.6 - width / 2) * factor, 62 + (top - y - height / 2) * factor].join(',')
  return (
    <svg viewBox="0 0 212 124" className="w-full max-w-56 bg-stone-950" role="img"
      aria-label="Approximate map limits with north at the top">
      <polygon points={outline.map(point).join(' ')} fill="#0e749066" className="text-cyan-200" stroke="currentColor" strokeWidth="2" />
      {currentBounds && <polygon
        points={([[west, north], [east, north], [east, south], [west, south]] as const).map(point).join(' ')}
        fill="none" className="text-amber-300" stroke="currentColor" strokeDasharray="5 3" strokeWidth="2" />}
    </svg>
  )
}

/** Ask a person to recognise the product. The grid alone cannot identify the cartography. */
export function DiscoveryReview({ preview, prepare, dismiss }: {
  readonly preview: DiscoveryPreview
  readonly prepare: () => void
  readonly dismiss: () => void
}) {
  const [west, south, east, north] = preview.bounds
  return (
    <div className="space-y-3 border border-cyan-700 bg-stone-950/50 p-4 text-sm text-stone-200"
      data-testid="discovery-preview">
      <p className="font-bold text-stone-100">Check your Discovery map before preparing it</p>
      <div className="flex flex-wrap items-center gap-4">
        <div>
          <Outlines preview={preview} />
          <p className="text-xs text-cyan-200">Solid · supplied area</p>
          {preview.currentBounds && <p className="text-xs text-amber-300">Dashed · current limits</p>}
        </div>
        {preview.artwork && <img width="144" height="144" src={'data:image/png;base64,' + preview.artwork}
          alt="Sample from the supplied image" />}
        <div className="min-w-48 flex-1 space-y-1">
          <p>File limits · {south.toFixed(3)}–{north.toFixed(3)}°N, {Math.abs(west).toFixed(3)}–{Math.abs(east).toFixed(3)}°W</p>
          <p>{preview.artwork ? `Rough estimate · ${size(preview.estimate * 0.65)} to ${size(preview.estimate * 1.5)} extra`
            : 'No visible sample. Space estimate unavailable.'}</p>
          <p>{size(preview.free)} free · 1 GiB reserved for tracking</p>
          <p className="text-xs">Actual size can vary. Setup stops if space runs low.</p>
        </div>
      </div>
      {preview.uncertain > 0 && (
        <p role="status" className="font-semibold text-amber-300">
          {preview.uncertain} of {preview.sampled} samples are blank, partial or uncertain, including edges.
        </p>
      )}
      <p>The preview can miss gaps. Check that you chose your licensed Discovery map. Relief and slope images can have the same location.</p>
      {preview.replacing && <p className="font-semibold text-amber-300">
        Saving will replace your current map. You may lose detail inside the outline and any coverage outside it.
        Keep your current map if unsure.
      </p>}
      <div className="flex flex-wrap gap-3">
        <button className="sar-button px-4 py-2" onClick={dismiss} type="button">
          {preview.replacing ? 'Keep current map' : 'Cancel'}
        </button>
        <button className="sar-button px-4 py-2" onClick={prepare} type="button" data-testid="prepare-discovery-geotiff">
          Prepare Discovery offline
        </button>
      </div>
    </div>
  )
}
