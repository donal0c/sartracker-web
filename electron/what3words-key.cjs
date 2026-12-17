const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

/**
 * Linux safeStorage can stall the entire Electron event loop on a locked keyring.
 * Use Secret Service out of process, with no shell, profile path or key in argv.
 * Only lookup with no matching item may return an empty result.
 */
function linuxKey(userDataPath, command, key, execute, signal) {
  const profile = createHash('sha256').update(userDataPath).digest('hex')
  const args = [command]
  if (command === 'store') args.push('--label=SAR Tracker what3words')
  args.push('application', 'sartracker-what3words', 'profile', profile)
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Secret Service unavailable'))
    const child = execute('/usr/bin/secret-tool', args, {
      timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4096, signal,
    }, (error, stdout, stderr) => {
      if (error) {
        if (command === 'lookup' && error.code === 1 && !stderr && !stdout) resolve(null)
        else fail()
        return
      }
      resolve(command === 'lookup' ? stdout.trim() : null)
    })
    child.stdin.on('error', fail)
    child.stdin.end(key)
  })
}

/** Only the dedicated desktop service has access to these secrets. */
function createWordKeyStore({ userDataPath, safeStorage, platform = process.platform, execute = execFile }) {
  if (platform === 'linux') {
    const read = signal => linuxKey(userDataPath, 'lookup', undefined, execute, signal)
    return {
      read,
      save: key => linuxKey(userDataPath, 'store', key, execute),
      // clear alone cannot distinguish an absent entry from a locked one.
      async remove() {
        if (await read() !== null) await linuxKey(userDataPath, 'clear', undefined, execute)
      },
    }
  }

  const file = path.join(userDataPath, 'what3words.enc')
  /** Refuse any fallback when the OS protection is unavailable. */
  function secureStorage() {
    if (!['darwin', 'win32'].includes(platform) || !safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure storage unavailable')
    }
    return safeStorage
  }
  return {
    async read() {
      let bytes
      try {
        bytes = await fs.readFile(file)
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
      return secureStorage().decryptString(bytes)
    },
    async save(key) {
      const encrypted = secureStorage().encryptString(key)
      const temp = file + '.' + randomUUID()
      try {
        await fs.writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' })
        await fs.rename(temp, file)
      } finally {
        await fs.rm(temp, { force: true })
      }
    },
    remove: () => fs.rm(file, { force: true }),
  }
}

module.exports = { createWordKeyStore }
