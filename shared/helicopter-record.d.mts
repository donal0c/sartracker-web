import type { Helicopter } from '../src/infrastructure/mission-store/tauri-mission-store'

type RecordOrEmpty = Helicopter | null | undefined
export function sameAircraftRecord(left: RecordOrEmpty, right: RecordOrEmpty): boolean
export function verifyAircraftRecord(current: RecordOrEmpty, expected: RecordOrEmpty, id: string | null | undefined): void
export function validAircraftHeading(value: number | null): value is number
