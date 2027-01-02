/** Names one exact fix by source identity, moment and place. */
export function hashFix(id: string | null | undefined, ms: number, lon: number, lat: number): number
/** Names a source identity alone, or returns 0 when there is none. */
export function hashSourceId(id: string | null | undefined): number
