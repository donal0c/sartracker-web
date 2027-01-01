/** All recorded paths, including the canonical one. Unknown presence is not absence. */
export type GpxSourceRecord = {
  readonly canonicalPath: string
  readonly paths: readonly string[]
  readonly missingPaths: readonly string[]
  readonly retired: boolean
  readonly revision: number
  readonly displayName: string
  readonly outingId: string | null
}

/** Machine-local observations never replace the evidence or operator visibility settings. */
export type GpxSourceState = {
  readonly unconfirmedGpxFolders?: readonly { root: string; identity: string }[]
  readonly savedCopies?: readonly string[]
  readonly gpxSources?: Readonly<Record<string, GpxSourceRecord>>
  readonly missingGpxIds?: readonly string[]
  readonly returnedRetiredGpxIds?: readonly string[]
  readonly gpxSourceWarning?: string | null
}
