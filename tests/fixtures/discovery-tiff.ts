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
  return assembleTiff(bytes, changes)
}

/** Build standard TIFF offsets without using the decoder under test. */
function assembleTiff(bytes: Buffer, changes: Record<number, number[]>, big = false, overview = false) {
  const size = 256
  const tags = {
    256: [size], 257: [size], 258: [8, 8, 8], 259: [8], 262: [2], 277: [3],
    322: [size], 323: [size], 324: [4096], 325: [bytes.length],
    33550: [2, 2, 0], 33922: [0, 0, 0, 599744, 750256, 0],
    34735: [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2157],
    ...changes,
  }
  const file = Buffer.alloc(4096 + bytes.length + (overview ? 3 : 0))
  const write = (value: number, at: number, width: number) =>
    big ? file.writeUIntBE(value, at, width) : file.writeUIntLE(value, at, width)
  file.write(big ? 'MM' : 'II')
  write(42, 2, 2)
  write(8, 4, 4)
  const fields = Object.entries(tags).filter(([, values]) => values.length)
  write(fields.length, 8, 2)
  let offset = 1024
  for (const [index, [name, values]] of fields.entries()) {
    const tag = Number(name)
    const start = 10 + index * 12
    const width = [33550, 33922].includes(tag) ? 8 :
      [273, 279, 324, 325].includes(tag) || values[0] > 65535 ? 4 : 2
    write(tag, start, 2)
    write(width === 8 ? 12 : width === 4 ? 4 : 3, start + 2, 2)
    write(values.length, start + 4, 4)
    const indirect = values.length * width > 4
    if (indirect) write(offset, start + 8, 4)
    values.forEach((v, i) => {
      const at = (indirect ? offset : start + 8) + i * width
      if (width === 8) {
        if (big) file.writeDoubleBE(v, at)
        else file.writeDoubleLE(v, at)
      } else write(v, at, width)
    })
    offset += values.length * width
  }
  bytes.copy(file, 4096)
  if (overview) {
    write(512, 10 + fields.length * 12, 4)
    const tiny = [[254, 1], [256, 1], [257, 1], [258, 8], [259, 1], [262, 1], [273, 4096 + bytes.length],
      [277, 1], [278, 1], [279, 1]]
    write(tiny.length, 512, 2)
    tiny.forEach(([tag, value], i) => {
      write(tag, 514 + i * 12, 2)
      write(tag === 273 || tag === 254 ? 4 : 3, 516 + i * 12, 2)
      write(1, 518 + i * 12, 4)
      write(value, 522 + i * 12, tag === 273 || tag === 254 ? 4 : 2)
    })
  }
  return file
}

/** Non-aligned edges force a short final strip or padding outside the purchased extent. */
export function layoutTiff(layout: 'tiles' | 'strips' | 'palette' | 'alpha' | 'white-edge') {
  const strips = layout === 'strips'
  const w = strips ? 300 : 160, h = strips ? 7 : 160
  const channels = layout === 'alpha' ? 4 : layout === 'palette' ? 1 : 3
  const blocks: Buffer[] = []
  for (let y = 0; y < 300; y += h) for (let x = 0; x < 300; x += w) {
    const rows = strips ? Math.min(h, 300 - y) : h
    const data = Buffer.alloc(w * rows * channels)
    for (let j = 0; j < rows; j++) for (let i = 0; i < w; i++) {
      const start = (j * w + i) * channels
      data[start] = x + i
      if (channels >= 3) {
        data[start + 1] = y + j
        data[start + 2] = 9
      }
      if (channels === 4) data[start + 3] = x + i >= 150 ? 0 : 255
      if (layout === 'white-edge' && x + i >= 150) data.fill(255, start, start + 3)
    }
    if (layout === 'tiles') {
      for (let j = 0; j < rows; j++) for (let i = w * channels - 1; i >= channels; i--) {
        const k = j * w * channels + i
        data[k] -= data[k - channels]
      }
    }
    blocks.push(strips ? data : deflateSync(data))
  }
  let at = 4096
  const offsets = blocks.map(block => { const offset = at; at += block.length; return offset })
  const lengths = blocks.map(block => block.length)
  return assembleTiff(Buffer.concat(blocks), {
    256: [300], 257: [300], 258: Array(channels).fill(8), 259: [strips ? 1 : 8],
    262: [channels === 1 ? 3 : 2], 277: [channels], 317: [layout === 'tiles' ? 2 : 1],
    320: channels === 1 ? Array.from({ length: 768 }, (_, i) => (i % 256) * 257) : [],
    338: channels === 4 ? [2] : [],
    273: strips ? offsets : [], 278: strips ? [7] : [], 279: strips ? lengths : [],
    322: strips ? [] : [w], 323: strips ? [] : [h], 324: strips ? [] : offsets, 325: strips ? [] : lengths,
  }, strips, layout === 'tiles')
}
