import { useLayoutEffect } from 'react'
import { geodesicPolygonArea } from '../features/drawings/drawing-math'
import { SEARCH_AREA_STATUSES, type DrawingDraft } from '../features/drawings/drawing-types'
import { ColorPaletteInput } from './color-palette-input'
import { Field, ReadOnlyGrid, SelectField, TextAreaField } from './drawing-fields'
import DayFields from './day-fields'

/** Area-only inputs. The dialog owns the name, focus, cancellation and pending save. */
export default function SearchAreaSection(props: {
  readonly onReady: (ready: boolean) => void
  readonly draft: Extract<DrawingDraft, { type: 'search_area' }>
  readonly onChange: (draft: Extract<DrawingDraft, { type: 'search_area' }>) => void
}) {
  const ready = props.onReady
  useLayoutEffect(() => {
    ready(true)
    return () => ready(false)
  }, [ready])
  const areaSqM =
    props.draft.points.length >= 3 ? geodesicPolygonArea(closeRing(props.draft.points)) : 0

  return (
    <>
      <ReadOnlyGrid
        items={[
          { label: 'Area', value: `${areaSqM.toFixed(0)} m²` },
        ]}
      />
      <DayFields type="search_area" id={props.draft.id} value={props.draft.dayLinks}
        change={dayLinks => props.onChange({ ...props.draft, dayLinks })} />
      <section className="grid gap-4 md:grid-cols-2">
        <Field
          label="Team"
          maxLength={120}
          onChange={(value) => props.onChange({ ...props.draft, team: value })}
          testId="drawing-search-area-team-input"
          value={props.draft.team}
        />
        <SelectField
          label="Status"
          onChange={(value) => props.onChange({ ...props.draft, status: value })}
          options={SEARCH_AREA_STATUSES}
          testId="drawing-search-area-status-input"
          value={props.draft.status}
        />
        <Field
          label="POA %"
          maxLength={8}
          onChange={(value) => props.onChange({ ...props.draft, poaPercent: value })}
          testId="drawing-search-area-poa-input"
          value={props.draft.poaPercent}
        />
        <Field
          label="Label Size"
          maxLength={8}
          onChange={(value) => props.onChange({ ...props.draft, labelFontSize: value })}
          testId="drawing-search-area-label-font-size-input"
          value={props.draft.labelFontSize}
        />
        <ColorPaletteInput
          label="Outline and Fill Colour"
          onChange={(value) => props.onChange({ ...props.draft, fillColor: value })}
          testId="drawing-search-area-fill-color-input"
          value={props.draft.fillColor}
        />
        <label className="flex items-center gap-3 rounded-xl border border-stone-700 bg-stone-950/60 px-3 py-3 text-sm text-stone-100">
          <input
            checked={props.draft.showLabel}
            className="h-5 w-5"
            data-testid="drawing-search-area-show-label-input"
            onChange={(event) =>
              props.onChange({ ...props.draft, showLabel: event.currentTarget.checked })
            }
            type="checkbox"
          />
          <span>
            <span className="block text-xs font-black uppercase tracking-[0.16em] text-stone-200">
              Show name on map
            </span>
            <span className="mt-1 block text-xs text-stone-400">
              Hide this when many search areas would clutter the map.
            </span>
          </span>
        </label>
        <Field
          label="Terrain"
          maxLength={120}
          onChange={(value) => props.onChange({ ...props.draft, terrain: value })}
          testId="drawing-search-area-terrain-input"
          value={props.draft.terrain}
        />
      </section>
      <TextAreaField
        label="Notes"
        maxLength={2_000}
        onChange={(value) => props.onChange({ ...props.draft, notes: value })}
        testId="drawing-search-area-notes-input"
        value={props.draft.notes}
      />
    </>
  )
}

function closeRing(points: readonly (readonly [number, number])[]): readonly (readonly [number, number])[] {
  const first = points[0]
  if (first === undefined) {
    return points
  }

  const last = points.at(-1) ?? first
  if (first[0] === last[0] && first[1] === last[1]) {
    return points
  }

  return [...points, first]
}
