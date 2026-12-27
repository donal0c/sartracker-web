/** Synthetic striped native image for lifecycle tests that run outside Electron. */
export function stripedBitmap() {
  const bitmap = Buffer.alloc(256 * 256 * 4, 255)
  for (let i = 0; i < bitmap.length; i += 8) bitmap[i] = 0
  return { bitmap, width: 256 }
}
