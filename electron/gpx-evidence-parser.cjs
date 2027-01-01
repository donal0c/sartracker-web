const { SaxesParser } = require('saxes')

/** Parses ordered GPX evidence with explicit point/segment rejection provenance. */
function parseGpxEvidence(contents, fileName, scalarParsers, allowDisconnected = false) {
  const parser = new SaxesParser({ xmlns: true })
  const segments = []
  const points = []
  const rejections = []
  let trackName = null
  let trackPointStart = 0
  let segmentIndex = -1
  let pointIndex = -1
  let segmentPoints = null
  let segmentStart = 0
  let positionGapCount = 0
  let point = null
  let capture = null
  let capturedText = ''
  const frames = []
  let namespace = null

  // Throw immediately: saxes must never recover into a partially accepted document.
  parser.on('error', () => { throw new Error(`GPX file could not be parsed: ${fileName}`) })
  parser.on('doctype', () => { throw new Error('GPX document type is not supported.') })
  parser.on('opentag', (tag) => {
    const parent = frames.at(-1)
    if (capture !== null) {
      const field = { 'track-name': 'name', elevation: 'ele', timestamp: 'time', fix: 'fix' }[capture]
      throw new Error(`GPX ${field} must be a single text value.`)
    }
    if (parent === undefined) {
      if (tag.local !== 'gpx' || !['', 'http://www.topografix.com/GPX/1/0', 'http://www.topografix.com/GPX/1/1'].includes(tag.uri)) {
        throw new Error('GPX document root is not supported.')
      }
      namespace = tag.uri
    }
    const expectedParent = { trk: 'gpx', trkseg: 'trk', trkpt: 'trkseg', name: 'trk', ele: 'trkpt', time: 'trkpt', fix: 'trkpt' }
    const name = tag.uri === namespace && (parent === undefined || parent.name === expectedParent[tag.local])
      ? tag.local : null
    const opaqueExtension = parent?.opaqueExtension === true || tag.local === 'extensions'
    if (!opaqueExtension && ['trk', 'trkseg', 'trkpt'].includes(tag.local) && name === null) {
      throw new Error(`GPX ${tag.uri !== namespace ? 'namespace_mismatch' : 'non_canonical_structure'}: ${tag.local}.`)
    }
    if (['name', 'ele', 'time', 'fix'].includes(name)) {
      if (parent.scalars.has(name)) throw new Error(`GPX ${name} must be a single text value.`)
      parent.scalars.add(name)
    }
    frames.push({ name, scalars: new Set(), opaqueExtension })
    if (name === 'trk') { trackName = null; trackPointStart = points.length }
    if (name === 'trkseg') {
      segmentIndex += 1
      segmentStart = points.length
      pointIndex = -1
      segmentPoints = []
    }
    if (name === 'trkpt') {
      pointIndex += 1
      point = { latSource: attributeValue(tag.attributes.lat), lonSource: attributeValue(tag.attributes.lon), elevationSource: null, timestampSource: null }
    }
    if (name === 'name' && point === null && segmentPoints === null) beginCapture('track-name')
    if (name === 'ele' && point !== null) beginCapture('elevation')
    if (name === 'time' && point !== null) beginCapture('timestamp')
    if (name === 'fix' && point !== null) beginCapture('fix')
  })
  parser.on('text', (value) => { if (capture !== null) capturedText += value })
  parser.on('cdata', (value) => { if (capture !== null) capturedText += value })
  parser.on('closetag', () => {
    const { name } = frames.pop()
    if (name === 'name' && capture === 'track-name') {
      trackName = capturedText.trim() || null
      endCapture()
    }
    if (name === 'ele' && capture === 'elevation' && point !== null) {
      point.elevationSource = capturedText.trim()
      endCapture()
    }
    if (name === 'time' && capture === 'timestamp' && point !== null) {
      point.timestampSource = capturedText.trim()
      endCapture()
    }
    if (name === 'fix' && capture === 'fix' && point !== null) {
      point.fix = capturedText.trim()
      endCapture()
    }
    if (name === 'trkpt' && point !== null && segmentPoints !== null) {
      const parsedPoint = normalizePoint(
        point,
        trackName,
        segmentIndex,
        pointIndex,
        rejections,
        scalarParsers,
      )
      if (parsedPoint !== null) {
        points.push(parsedPoint)
        segmentPoints.push([parsedPoint.lon, parsedPoint.lat])
      } else {
        positionGapCount += 1
        if (segmentPoints.length >= 2) segments.push(segmentPoints)
        segmentPoints = []
      }
      point = null
    }
    if (name === 'trkseg' && segmentPoints !== null) {
      if (segmentPoints.length >= 2) segments.push(segmentPoints)
      if (points.length - segmentStart < 2) rejections.push({ kind: 'segment', segment_index: segmentIndex, point_index: null, reason: 'insufficient_segment_points', source_value: String(points.length - segmentStart) })
      segmentPoints = null
    }
    if (name === 'trk') {
      for (let index = trackPointStart; index < points.length; index += 1) points[index].track_name = trackName
    }
  })
  try {
    parser.write(contents).close()
  } catch (error) {
    throw withGpxRejections(error, rejections)
  }
  if (segments.length === 0 && !allowDisconnected) {
    throw withGpxRejections(
      new Error('GPX file does not contain any track segments.' + (positionGapCount ? ' No two consecutive positions remain after excluding invalid coordinates or points with no fix.' : '')),
      rejections,
    )
  }
  const dated = points.filter((entry) => entry.timestamp !== null).length
  return {
    geometryJson: JSON.stringify({ type: 'MultiLineString', coordinates: segments }),
    trackCount: segments.length,
    positionGapCount,
    points,
    rejections,
    timingClass: dated === 0 ? 'undated' : dated === points.length ? 'fully_dated' : 'partially_dated',
  }

  function beginCapture(nextCapture) { capture = nextCapture; capturedText = '' }
  function endCapture() { capture = null; capturedText = '' }
}

/** Adds already-observed parser rejections to a source-level failure without changing its reason. */
function withGpxRejections(error, rejections) {
  const failure = error instanceof Error ? error : new Error(String(error))
  failure.gpxRejections = rejections.map((entry) => ({ ...entry }))
  return failure
}

function normalizePoint(source, trackName, segmentIndex, pointIndex, rejections, scalarParsers) {
  if (source.fix?.toLowerCase() === 'none') {
    rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'no_fix', source_value: source.fix })
    return null
  }
  const lat = scalarParsers.parseGpxDecimal(source.latSource)
  const lon = scalarParsers.parseGpxDecimal(source.lonSource)
  if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_coordinates', source_value: `lat=${source.latSource ?? ''};lon=${source.lonSource ?? ''}` })
    return null
  }
  const elevation = scalarParsers.parseGpxDecimal(source.elevationSource)
  if (source.elevationSource !== null && elevation === null) rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_elevation', source_value: source.elevationSource })
  const timestamp = scalarParsers.parseExplicitGpxTimestamp(source.timestampSource)
  if (source.timestampSource !== null && timestamp === null) rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_timestamp', source_value: source.timestampSource })
  return { segment_index: segmentIndex, point_index: pointIndex, track_name: trackName, lat, lon, elevation, timestamp }
}

function attributeValue(value) {
  if (typeof value === 'string') return value
  return typeof value?.value === 'string' ? value.value : null
}

module.exports = { parseGpxEvidence }
