export type StartSelectionBasis = {
  readonly server_url: string
  readonly login: string
  readonly connection_number: number
  readonly selection_version: number
}
export function normalizeStartSelectionBasis(value: unknown): StartSelectionBasis
export function describeStaleStartSelection(
  current: StartSelectionBasis | null,
  captured: StartSelectionBasis,
): string | null
