const storageHelp = 'Unlock the keyring and try again. On Ubuntu or Debian, check that libsecret-tools is installed.'
export const saveKeyFailure = `Could not confirm saving the key. ${storageHelp} For temporary use, enter the key again and choose Use until quit.`

export const wordMessages = {
  idle: '',
  saved: 'Key saved on this computer. Test it online before use.',
  session: 'Temporary key active until the app quits. Any saved key will be used again afterwards.',
  removed: 'Key removed from this computer.',
  removeFailed: `Could not confirm removal. A saved key may remain. Any temporary key is still active. ${storageHelp}`,
  cleared: 'Temporary key cleared. Any saved key is active again.',
  tested: 'The active key worked for a sample address. Confirm team permissions and limits separately.',
  missing: 'No key found. Add your team key in Settings → Mapping.',
  storage: `Could not access secure storage. ${storageHelp} You can also enter the key in Settings → Mapping and choose Use until quit.`,
  rejected: 'Invalid key. Check your team key in Settings → Mapping and replace it.',
  denied: 'Access denied. Check key restrictions and conversion access with your team.',
  limit: 'Conversion may be disabled or the plan limit reached. Ask your team to check conversion access and remaining quota. For a location now, ask for a grid reference.',
  rateLimited: 'Too many requests. Wait before trying again or ask for a grid reference.',
  address: 'Check the three words and their order. Use dots between words, like filled.count.soap.',
  network: 'Could not reach what3words. Check the connection and try again, or ask for a grid reference.',
  service: 'what3words is unavailable. Try later or ask for a grid reference.',
  invalid: 'No reliable match. Check the words with the caller or ask for a grid reference.',
  desktop: 'Online lookup is available in the desktop app only.',
  busy: 'Another what3words action is still running. Try again shortly.',
  cancelled: 'Lookup cancelled.',
  locked: 'The saved key is protected. Enter the settings passphrase at the top of Settings, then try again. Use until quit works without it.',
  failed: 'The desktop app could not confirm this action. Check the key before trying again.',
} as const

export type WordAction =
  | { action: 'save' | 'session', key: string }
  | { action: 'status' | 'clearSession' | 'remove' }
  | { action: 'test' | 'cancel', id: string }
  | { action: 'lookup', words: string, id: string }

export type WordReply =
  | { code: keyof typeof wordMessages }
  | { code: 'found', latitude: number, longitude: number }

export type WordRequest = (input: WordAction) => Promise<WordReply>

/** Browser builds have no local credential or network fallback. */
export async function requestWords(input: WordAction): Promise<WordReply> {
  const request = window.sartrackerElectron?.what3words
  if (!request) return { code: 'desktop' }
  try {
    return await request(input)
  } catch {
    return { code: 'failed' }
  }
}
