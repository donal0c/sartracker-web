import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'

import type { GpxImportFileInput, WatchedGpxDirectoryListing } from '../../features/gpx/start-gpx-runtime'

export type GpxImportSource = {
  readonly scanAreaTree?: (missionId: string, root: string) => Promise<{ paths: readonly string[]; warning?: string }>
  readonly areaFolders?: {
    readonly move?: import('../../features/gpx/gpx-source-state').GpxFileMove
    readonly preview: (missionId: string, root: string) => Promise<{ folders: number; files: number; examples: string[]; warning?: string }>
    readonly list: (missionId: string, root: string) => Promise<{ names: readonly string[]; incomplete: boolean }>
    readonly create: (missionId: string, root: string, name: string) => Promise<string>
    readonly check: (missionId: string, root: string, name: string) => Promise<string>
  }
  readonly chooseFilePaths: () => Promise<readonly string[]>
  readonly chooseDirectoryPath: () => Promise<string | null>
  readonly readFiles: (paths: readonly string[]) => Promise<readonly GpxImportFileInput[]>
  readonly listDirectoryFiles: (directoryPath: string) => Promise<readonly GpxImportFileInput[]>
  readonly listDirectoryPaths?: (directoryPath: string) => Promise<readonly string[]>
  /** A watched folder's listing: not held to the 100-file selection cap [DON-350]. */
  readonly listWatchedDirectoryPaths?: (directoryPath: string) => Promise<WatchedGpxDirectoryListing>
}

/**
 * Wraps desktop-native GPX file/folder selection and file loading for the GPX runtime.
 */
export function createTauriGpxImportSource(): GpxImportSource {
  return {
    chooseFilePaths: async () => normalizePaths(await openGpxFilesDialog()),
    chooseDirectoryPath: async () => normalizeDirectory(await openGpxDirectoryDialog()),
    readFiles: async (paths) =>
      invoke<readonly GpxImportFileInput[]>('read_gpx_files', { paths: [...paths] }),
    listDirectoryFiles: async (directoryPath) =>
      invoke<readonly GpxImportFileInput[]>('list_gpx_directory_files', { directoryPath }),
  }
}

async function openGpxFilesDialog(): Promise<string | string[] | null> {
  return await open({
    multiple: true,
    directory: false,
    filters: [{ name: 'GPX tracks', extensions: ['gpx'] }],
  })
}

async function openGpxDirectoryDialog(): Promise<string | string[] | null> {
  return await open({
    multiple: false,
    directory: true,
  })
}

function normalizePaths(selection: string | string[] | null): readonly string[] {
  if (selection === null) {
    return []
  }

  return (Array.isArray(selection) ? selection : [selection]).filter(
    (path): path is string => typeof path === 'string' && path.trim() !== '',
  )
}

function normalizeDirectory(selection: string | string[] | null): string | null {
  const [directory] = normalizePaths(selection)
  return directory ?? null
}
