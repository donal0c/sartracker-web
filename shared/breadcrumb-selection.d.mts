export const MAX_REMOVAL_POSITIONS: number
export const MAX_SELECTION_AREAS: number
export const MAX_SHAPE_POINTS: number
export const MAX_PICKED_POINTS: number
export type BreadcrumbSelectionMode = 'outside_areas' | 'inside_areas' | 'inside_shape' | 'points'
export type BreadcrumbSelectionInput = {
  readonly missionId: string
  readonly mode: BreadcrumbSelectionMode
  readonly areaIds?: readonly string[]
  readonly shape?: readonly (readonly [number, number])[]
  readonly points?: readonly { readonly lon: number; readonly lat: number; readonly radiusMetres: number }[]
  /** Null or absent means everybody. */
  readonly deviceIds?: readonly string[] | null
  /** From is included, to is not. */
  readonly from?: string | null
  readonly to?: string | null
}
export type NormalizedBreadcrumbSelection = Omit<BreadcrumbSelectionInput, 'from' | 'to' | 'deviceIds'> & {
  readonly deviceIds: readonly string[] | null
  readonly from: number | null
  readonly to: number | null
}
type Polygon = readonly (readonly (readonly [number, number])[])[]
export function normalizeBreadcrumbSelection(input: BreadcrumbSelectionInput): NormalizedBreadcrumbSelection
export function readAreaPolygons(geometryJson: string, name: string): readonly Polygon[]
export function selectBreadcrumbs<Row extends { readonly lon: number; readonly lat: number }>(
  selection: NormalizedBreadcrumbSelection,
  polygons: readonly Polygon[],
  rows: () => Iterable<Row>,
): Iterable<Row>
