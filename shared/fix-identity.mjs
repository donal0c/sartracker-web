const numbers = new Float64Array(3)
const words = new Uint32Array(numbers.buffer)

/**
 * Names one exact fix by its source identity, moment and place, as a 53-bit
 * number. A long trail can then be compared without holding its rows. Two
 * different fixes of one person matching by chance is about one in a billion
 * even on a million-fix trail, and would only leave a bend out of a thinned line.
 */
export function hashFix(id, ms, lon, lat) {
  numbers[0] = ms
  // Adding zero makes -0 and 0 one place.
  numbers[1] = lon + 0
  numbers[2] = lat + 0
  return mix(id, words)
}

/** Names a source identity alone, or returns 0 when there is none. */
export function hashSourceId(id) {
  const text = id?.trim()
  return text ? mix(text, []) : 0
}

/** Mixes text, then words, into one whole number that a double holds exactly. */
function mix(id, extra) {
  const text = id?.trim() ?? ''
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  for (let index = 0; index < extra.length; index += 1) {
    a = Math.imul(a ^ extra[index], 2654435761)
    b = Math.imul(b ^ extra[index], 1597334677)
    a ^= a >>> 15
    b ^= b >>> 13
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return 4294967296 * (2097151 & b) + (a >>> 0)
}
