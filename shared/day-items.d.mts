export function areaDays(value?: string | null): readonly string[]
export function dayAssociation(input: { readonly type: string; readonly received_day_id?: string | null
  readonly search_day_ids_json?: string | null; readonly expected_day?: string | null; readonly expected_day_revision?: number },
existing: { readonly received_day_id?: string | null; readonly search_day_ids_json?: string | null; readonly day_revision?: number } | null,
belongs: (id: string) => boolean): string | null
