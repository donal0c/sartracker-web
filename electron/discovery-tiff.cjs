'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { inflateSync } = require('node:zlib')

/** Emit only fixed, operator-facing errors across the worker boundary. */
function check(ok, reason = 'The map file is incomplete or unsupported. Ask for a finished ITM GeoTIFF.') {
  if (!ok) throw new DiscoveryError('Discovery: ' + reason)
}
class DiscoveryError extends Error {}

/** A single self-contained image only. Never silently override companion positioning. */
function snapshot(file, fd) {
  const stat = fs.lstatSync(file, { bigint: true })
  const stamp = s => [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':')
  check(stat.isFile() && stamp(stat) === stamp(fs.fstatSync(fd, { bigint: true })),
    'The source changed. Choose the file again.')
  const base = path.parse(file).name.toLowerCase()
  const names = new Set(['.tfw', '.tfwx', '.tifw', '.tiffw', '.wld', '.prj', '.aux', '.aux.xml', '.tab', '.xml',
    '.msk', '.ovr', '.rpb'].flatMap(ext => [base + ext, path.basename(file).toLowerCase() + ext]))
  const dir = fs.opendirSync(path.dirname(file))
  try {
    let entry
    while ((entry = dir.readSync())) {
      check(!names.has(entry.name.toLowerCase()), 'Supporting files found. Ask for a single map with its positioning built in.')
    }
  } finally { dir.closeSync() }
  return { identity: stamp(stat), size: Number(stat.size) }
}

/** Read exactly the bounded region. A disconnected drive or short read is fatal. */
function read(fd, offset, length, size) {
  check(offset >= 0 && length > 0 && length <= 16 * 1024 ** 2 && offset + length <= size)
  const buffer = Buffer.allocUnsafe(length)
  for (let done = 0; done < length;) {
    const n = fs.readSync(fd, buffer, done, length - done, offset + done)
    check(n > 0)
    done += n
  }
  return buffer
}

/** Classic TIFF only. Keep block tables packed and cap directory work independently of file size. */
function directories(fd, size) {
  const header = read(fd, 0, 8, size)
  const order = header.toString('latin1', 0, 2)
  check(order === 'II' || order === 'MM')
  const suffix = order === 'II' ? 'LE' : 'BE'
  const u16 = (b, i) => b['readUInt16' + suffix](i)
  const u32 = (b, i) => b['readUInt32' + suffix](i)
  const widths = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4]
  const reserved = []
  check(u16(header, 2) === 42, 'Choose a standard TIFF, not BigTIFF.')
  let offset = u32(header, 4)
  let primary
  let budget = 24 * 1024 ** 2
  for (let level = 0; offset; level++) {
    check(offset >= 8 && level < 20)
    const count = u16(read(fd, offset, 2, size), 0)
    check(count && count <= 128)
    const table = read(fd, offset + 2, count * 12 + 4, size)
    reserved.push([offset, offset + 6 + count * 12])
    const tags = new Map()
    for (let i = 0; i < count * 12; i += 12) {
      const key = u16(table, i)
      check(!tags.has(key))
      const length = u32(table, i + 4) * widths[u16(table, i + 2)]
      check(length > 0 && length <= 16 * 1024 ** 2)
      if (length > 4) {
        const start = u32(table, i + 8)
        check(start >= 8 && start + length <= size)
        reserved.push([start, start + length])
      }
      tags.set(key, i)
    }
    const field = (tag, limit = 1, formats = [3, 4]) => {
      const i = tags.get(tag)
      check(i !== undefined)
      const format = u16(table, i + 2)
      const n = u32(table, i + 4)
      check(formats.includes(format) && n > 0 && n <= limit)
      const width = format === 3 ? 2 : format === 4 ? 4 : 8
      const length = width * n
      budget -= length
      check(budget >= 0)
      const buf = length <= 4 ? table.subarray(i + 8, i + 12) : read(fd, u32(table, i + 8), length, size)
      const at = j => width === 2 ? u16(buf, j * 2) : width === 4 ? u32(buf, j * 4) : buf['readDouble' + suffix](j * 8)
      return { n, at }
    }
    const scalar = (tag, fallback) => tags.has(tag) ? field(tag).at(0) : fallback
    const values = (tag, max, format = 3) => {
      const { n, at } = field(tag, max, [format])
      return Array.from({ length: n }, (_, j) => at(j))
    }
    const width = scalar(256)
    const height = scalar(257)
    check(width && height && width <= 500000 && height <= 500000 && !tags.has(330) && !tags.has(255))
    if (level === 0) {
      check(scalar(254, 0) === 0)
      const ascii = tags.get(34737)
      const asciiLength = ascii !== undefined && u16(table, ascii + 2) === 2 ? u32(table, ascii + 4) : 0
      primary = { width, height, tags, scalar, field, values, asciiLength, reserved }
    } else {
      check(scalar(254) === 1 && width < primary.width && height < primary.height,
        'This file contains extra images or a mask. Ask for one self-contained colour map.')
      // Reduced images never supply pixels or positions. Reject an obviously truncated
      // purchase even when only the unused overview tables point beyond the end.
      const tiled = tags.has(324)
      const starts = field(tiled ? 324 : 273, 2000000)
      const lengths = field(tiled ? 325 : 279, starts.n)
      check(starts.n === lengths.n)
      for (let j = 0; j < starts.n; j++) {
        check(starts.at(j) >= 8 && lengths.at(j) && starts.at(j) + lengths.at(j) <= size)
      }
    }
    offset = u32(table, count * 12)
  }
  check(primary)
  return primary
}

/** Only an unambiguous EPSG identifier and unrotated outer corner are supported. */
function position({ tags, values, asciiLength }) {
  const reason = 'The position is unclear. Ask for a north-up ITM map with built-in coordinates (EPSG 2157, PixelIsArea).'
  check(!tags.has(42112) && !tags.has(42113),
    'Extra GDAL metadata or a no-data marker requires review. Ask for a prepared map package.')
  check([33550, 33922, 34735].every(k => tags.has(k)) &&
    ![34264, 33920, 34736, 50844].some(k => tags.has(k)), reason)
  const keys = values(34735, 128)
  check(keys[0] === 1 && keys[1] === 1 && [0, 1].includes(keys[2]) && keys.length === 4 + keys[3] * 4, reason)
  const required = new Map([[1024, 1], [1025, 1], [3072, 2157]])
  const allowed = new Map([...required, [3076, 9001], [2054, 9102], [2048, 4173]])
  const seen = new Set()
  for (let i = 4; i < keys.length; i += 4) {
    const [key, location, count, value] = keys.slice(i, i + 4)
    check(!seen.has(key), reason)
    seen.add(key)
    if ([1026, 2049, 3073].includes(key)) {
      check(location === 34737 && count > 0 && value + count <= asciiLength, reason)
    } else check(location === 0 && count === 1 && allowed.get(key) === value, reason)
    required.delete(key)
  }
  const [dx, dy, dz] = values(33550, 3, 12)
  const [x, y, z, left, top, elevation] = values(33922, 6, 12)
  check(required.size === 0 && x === 0 && y === 0 && z === 0 && elevation === 0 &&
    dz === 0 && Number.isFinite(left) && Number.isFinite(top) &&
    dx >= 0.25 && dx <= 20 && dy >= 0.25 && dy <= 20 && Math.abs(dx / dy - 1) < 0.01, reason)
  return { dx, dy, left, top }
}

/** Restrict the decoder to small independently decodable, interleaved eight-bit blocks. */
function openRaster(fd, size) {
  const image = directories(fd, size)
  const geometry = position(image)
  const { tags, width, height, scalar, field, values } = image
  const samples = scalar(277, 1)
  const indexed = scalar(262) === 3
  const compression = scalar(259, 1)
  const predictor = scalar(317, 1)
  const bits = values(258, 4)
  const formats = tags.has(339) ? values(339, 4) : [1]
  check((indexed ? samples === 1 : scalar(262) === 2 && [3, 4].includes(samples)) &&
    (samples === 4 ? scalar(338) === 2 : !tags.has(338)) && bits.length === samples &&
    bits.every(bit => bit === 8) && formats.every(v => v === 1) && [1, samples].includes(formats.length) &&
    [1, 8, 32946].includes(compression) && (predictor === 1 || compression !== 1 && predictor === 2) &&
    scalar(284, 1) === 1 &&
    scalar(274, 1) === 1 && scalar(266, 1) === 1 && !tags.has(34675) && !tags.has(32997) && !tags.has(32998),
    'Choose an upright 8-bit colour map, uncompressed or Deflate. Relief and slope layers are not supported.')
  const palette = indexed ? values(320, 768) : null
  check(indexed ? palette.length === 768 : !tags.has(320))
  const tiled = tags.has(322)
  // Narrow strips are practical within the row cache. Very wide ones would
  // repeatedly read full-width bands for adjacent tiles on the source drive.
  check(tiled || width <= 16384, 'This file uses very wide strips. Ask for a tiled GeoTIFF or a prepared map package.')
  check(tiled ? ![273, 278, 279].some(k => tags.has(k)) : ![323, 324, 325].some(k => tags.has(k)))
  const w = tiled ? scalar(322) : width
  const h = tiled ? scalar(323) : Math.min(height, scalar(278, height))
  check(w && h && w * h <= 2 ** 21 && (!tiled || (w % 16 === 0 && h % 16 === 0)),
    'Image blocks are too large or invalid. Ask for a tiled GeoTIFF.')
  const columns = Math.ceil(width / w)
  const count = columns * Math.ceil(height / h)
  check(count <= 2000000)
  const offsets = field(tiled ? 324 : 273, count)
  const lengths = field(tiled ? 325 : 279, count)
  check(count === offsets.n && count === lengths.n)
  // Packed numeric sort supports unordered TIFF blocks with at most 16 MB of
  // scratch. A classic offset (32 bits) and block index (21 bits) fit exactly.
  const order = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    order[i] = offsets.at(i) * 2 ** 21 + i
  }
  order.sort()
  image.reserved.sort((a, b) => a[0] - b[0])
  let end = 8, meta = 0
  for (const address of order) {
    const i = address % (2 ** 21)
    const start = offsets.at(i)
    const length = lengths.at(i)
    while (meta < image.reserved.length && image.reserved[meta][1] <= start) meta++
    check(start >= end && length && length <= 16 * 1024 ** 2 && start + length <= size &&
      (meta === image.reserved.length || start + length <= image.reserved[meta][0]))
    end = start + length
  }

  /** Demand exact decoded size. Reject hidden trailing streams and missing blocks. */
  function block(index) {
    const rows = tiled ? h : Math.min(h, height - index * h)
    const expected = w * rows * samples
    const data = read(fd, offsets.at(index), lengths.at(index), size)
    let result
    try {
      if (compression !== 1) result = inflateSync(data, { maxOutputLength: expected, info: true })
    } catch {
      throw new DiscoveryError('Discovery: A compressed block is damaged or oversized. Ask for a fresh copy of the map.')
    }
    const pixels = result ? result.buffer : data
    check(pixels.length === expected && (!result || result.engine.bytesWritten === data.length))
    if (predictor === 2) {
      const stride = w * samples
      for (let row = 0; row < expected; row += stride) {
        for (let i = row + samples; i < row + stride; i++) pixels[i] += pixels[i - samples]
      }
    }
    const packed = new Uint32Array(w * rows)
    for (let i = 0, j = 0; j < packed.length; i += samples, j++) {
      const r = pixels[i]
      packed[j] = palette
        ? Math.round(palette[r] / 257) | Math.round(palette[256 + r] / 257) << 8 | Math.round(palette[512 + r] / 257) << 16 | 0xff000000
        : r | pixels[i + 1] << 8 | pixels[i + 2] << 16 | (samples === 4 ? pixels[i + 3] : 255) << 24
    }
    return packed
  }
  return { ...geometry, width, height, w, h, columns, count, block }
}

module.exports = { openRaster, snapshot, check, DiscoveryError }
