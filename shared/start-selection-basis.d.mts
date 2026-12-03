export type StartSelectionBasis = {
  readonly server_url: string
  readonly login: string
  readonly connection_number: number
  readonly selection_version: number
}
export function normalizeStartSelectionBasis(value: unknown): StartSelectionBasis
type StartSelectionContent = {
  readonly groups: readonly { readonly traccar_group_id: string; readonly member_device_ids: readonly string[] }[]
  readonly devices: readonly { readonly traccar_device_id: string }[]
}
export function describeStaleStartSelection(
  current: StartSelectionBasis | null,
  captured: StartSelectionBasis,
  selection: StartSelectionContent,
): string | null
export function describeRosterContradiction(
  roster: { readonly origin: string; readonly groupByDevice: ReadonlyMap<string, string | null> } | null,
  captured: StartSelectionBasis,
  selection: StartSelectionContent,
): string | null
