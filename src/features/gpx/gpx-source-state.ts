/** All recorded paths, including the canonical one. Unknown presence is not absence. */
export type GpxSourceRecord = {
  readonly canonicalPath: string
  readonly paths: readonly string[]
  readonly missingPaths: readonly string[]
  readonly pendingPaths?: readonly string[]
  readonly uncheckedPaths?: readonly string[]
  readonly unverifiable?: boolean
  readonly unchecked?: boolean
  readonly retired: boolean
  readonly revision: number
  readonly displayName: string
  readonly outingId: string | null
}

/** Only the main process retains authority to apply the exact preview. */
export type GpxFileMove = (input:
  | { action: 'preview'; missionId: string; id: string; revision: number; source: string; root: string; folder: string }
  | { action: 'confirm' | 'resume' | 'defer'; missionId: string; token: string }
) => Promise<{ token: string; target: string }>

/** Machine-local observations never replace the evidence or operator visibility settings. */
export type GpxSourceState = {
  readonly sourceReadError?: string
  readonly pendingGpxMove?: { token: string; source: string; target: string; root: string; holding?: string } | null
  readonly statusUnavailable?: boolean
  readonly repairToken?: string | null
  readonly heldGpxIds?: readonly string[]
  readonly unconfirmedGpxFolders?: readonly { root: string; identity: string }[]
  readonly savedCopies?: readonly string[]
  readonly gpxSources?: Readonly<Record<string, GpxSourceRecord>> | undefined
  readonly unverifiedGpxCount?: number
  readonly missingGpxIds?: readonly string[]
  readonly returnedRetiredGpxIds?: readonly string[]
  readonly gpxSourceWarning?: string | null
}
