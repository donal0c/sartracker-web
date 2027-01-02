'use strict'

const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto')

const { normalizeRecoveryCode } = require('./archive-crypto.cjs')

const FREE_MISTAKES = 3
const MAX_WAIT_MS = 30_000
const MIN_PASSPHRASE_CHARACTERS = 12
const MAX_PASSPHRASE_BYTES = 1_024
// 32 MB for a fraction of a second, off the main thread. Archive encryption
// uses four times that, but this can run while a long search is being tracked.
const KDF = Object.freeze({ N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 })

/** One spelling for accented characters, whichever way a keyboard sends them; null if unusable. */
function readPassphrase(value) {
  if (typeof value !== 'string') return null
  const text = value.normalize('NFC')
  return text.trim() === '' || [...text].length < MIN_PASSPHRASE_CHARACTERS
    || Buffer.byteLength(text, 'utf8') > MAX_PASSPHRASE_BYTES ? null : text
}

/** One spelling for a typed recovery code; null if it cannot be one. */
function readRecoveryCode(value) {
  try {
    return normalizeRecoveryCode(value)
  } catch {
    return null
  }
}

function derive(secret, salt) {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, 32, KDF, (error, key) => error ? reject(error) : resolve(key))
  })
}

/** Creates the salted hash that is stored instead of a secret. */
async function createVerifier(secret) {
  const salt = randomBytes(32)
  return { salt: salt.toString('hex'), hash: (await derive(secret, salt)).toString('hex') }
}

/** Compares a secret with its stored hash in constant time. */
async function matches(secret, verifier) {
  return timingSafeEqual(await derive(secret, Buffer.from(verifier.salt, 'hex')), Buffer.from(verifier.hash, 'hex'))
}

/** Accepts only the exact stored shape of one salted hash. */
function isVerifier(value) {
  return [value?.salt, value?.hash].every((part) => typeof part === 'string' && /^[0-9a-f]{64}$/u.test(part))
}

/** Slows repeated wrong answers without ever locking anyone out for good. */
function createMistakes(monotonic) {
  let count = 0
  let until = 0
  return {
    retryAfterMs: () => Math.max(0, Math.ceil(until - monotonic())),
    note() {
      count += 1
      if (count >= FREE_MISTAKES) until = monotonic() + Math.min(MAX_WAIT_MS, 1_000 * 2 ** (count - FREE_MISTAKES))
    },
    clear() {
      count = 0
      until = 0
    },
  }
}

module.exports = { createMistakes, createVerifier, isVerifier, matches, readPassphrase, readRecoveryCode }
