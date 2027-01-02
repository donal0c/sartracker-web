'use strict'

const WORDS = 4
const key = new Uint32Array(WORDS)

/** Mixes one identity into four words. No two stored identities can realistically share all 128 bits. */
function encode(id, words, offset) {
  let a = 1779033703
  let b = 3144134277
  let c = 1013904242
  let d = 2773480762
  for (let index = 0; index < id.length; index += 1) {
    const code = id.charCodeAt(index)
    a = b ^ Math.imul(a ^ code, 597399067)
    b = c ^ Math.imul(b ^ code, 2869860233)
    c = d ^ Math.imul(c ^ code, 951274213)
    d = a ^ Math.imul(d ^ code, 2716044179)
  }
  a = Math.imul(c ^ (a >>> 18), 597399067)
  b = Math.imul(d ^ (b >>> 22), 2869860233)
  c = Math.imul(a ^ (c >>> 17), 951274213)
  d = Math.imul(b ^ (d >>> 19), 2716044179)
  words[offset] = a ^ b ^ c ^ d
  words[offset + 1] = b ^ a
  words[offset + 2] = c ^ a
  words[offset + 3] = d ^ a
}

/**
 * Remembers a few bits for each of very many record identities. A Map of the
 * strings would fill a mission worker's memory long before the largest set of
 * removals does; this keeps 17 bytes for each, outside that limit.
 */
function createIdentityFlags() {
  let slots = 1_024
  let words = new Uint32Array(slots * WORDS)
  let flags = new Uint8Array(slots)
  let size = 0

  /** The slot holding this identity, or the empty one where it belongs. */
  const find = (source, offset) => {
    let slot = source[offset] & (slots - 1)
    while (flags[slot] !== 0) {
      const at = slot * WORDS
      if (words[at] === source[offset] && words[at + 1] === source[offset + 1] &&
        words[at + 2] === source[offset + 2] && words[at + 3] === source[offset + 3]) return slot
      slot = (slot + 1) & (slots - 1)
    }
    return slot
  }

  const grow = () => {
    const [oldWords, oldFlags] = [words, flags]
    slots *= 2
    words = new Uint32Array(slots * WORDS)
    flags = new Uint8Array(slots)
    for (let old = 0; old < oldFlags.length; old += 1) {
      if (oldFlags[old] === 0) continue
      const slot = find(oldWords, old * WORDS)
      words.set(oldWords.subarray(old * WORDS, (old + 1) * WORDS), slot * WORDS)
      flags[slot] = oldFlags[old]
    }
  }

  return {
    /** Adds bits to an identity already encoded at this offset. Returns the bits it had before. */
    add(source, offset, bits) {
      if (size * 2 >= slots) grow()
      const slot = find(source, offset)
      const before = flags[slot]
      if (before === 0) {
        size += 1
        for (let word = 0; word < WORDS; word += 1) words[slot * WORDS + word] = source[offset + word]
      }
      flags[slot] = before | bits
      return before
    },
    /** The bits held for this identity, or 0. */
    read(id) {
      if (size === 0) return 0
      encode(id, key, 0)
      return flags[find(key, 0)]
    },
  }
}

module.exports = { IDENTITY_WORDS: WORDS, createIdentityFlags, encodeIdentity: encode }
