import { deflateSync } from 'node:zlib'

/** One synthetic map across the ITM origin. Never use a purchased file in tests. */
export function discoveryTiff(changes: Record<number, number[]> = {}, pixels?: Buffer) {
  const size = 256
  const raw = pixels ?? Buffer.alloc(size * size * 3)
  if (!pixels) {
    for (let i = 0; i < size * size; ++i) {
      raw[i * 3] = i % size
      raw[i * 3 + 1] = Math.floor(i / size)
    }
  }
  const bytes = deflateSync(raw)
  const tags = {
    256: [size], 257: [size], 258: [8, 8, 8], 259: [8], 262: [2], 277: [3],
    322: [size], 323: [size], 324: [4096], 325: [bytes.length],
    33550: [2, 2, 0], 33922: [0, 0, 0, 599744, 750256, 0],
    34735: [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2157],
    ...changes,
  }
  const file = Buffer.alloc(4096 + bytes.length)
  file.write('II')
  file.writeUInt16LE(42, 2)
  file.writeUInt32LE(8, 4)
  const fields = Object.entries(tags).filter(([, values]) => values.length)
  file.writeUInt16LE(fields.length, 8)
  let offset = 1024
  for (const [index, [name, values]] of fields.entries()) {
    const tag = Number(name)
    const start = 10 + index * 12
    const width = [33550, 33922].includes(tag) ? 8 : tag === 34735 || tag < 273 || tag === 277 ? 2 : 4
    file.writeUInt16LE(tag, start)
    file.writeUInt16LE(width === 8 ? 12 : width === 4 ? 4 : 3, start + 2)
    file.writeUInt32LE(values.length, start + 4)
    const indirect = values.length * width > 4
    if (indirect) file.writeUInt32LE(offset, start + 8)
    values.forEach((v, i) => {
      const at = (indirect ? offset : start + 8) + i * width
      if (width === 8) file.writeDoubleLE(v, at)
      else file.writeUIntLE(v, at, width)
    })
    offset += values.length * width
  }
  bytes.copy(file, 4096)
  return file
}
