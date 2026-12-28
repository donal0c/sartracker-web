/** Inspect at most two images at once and stop scheduling work when the view changes. */
export async function checkCachedRasterTiles(
  cache: Cache,
  urls: readonly string[],
  isCurrent: () => boolean,
) {
  let cachedTiles = 0
  let unreadable = 0
  for (let index = 0; index < urls.length && isCurrent(); index += 2) {
    const results = await Promise.all(urls.slice(index, index + 2).map(async url => {
      // MapLibre's ImageRequest sets this header before the worker sees the
      // request. A bare URL can select the wrong variant under Vary: Accept.
      const request = new Request(url, { headers: { Accept: 'image/webp,*/*' } })
      const response = await cache.match(request)
      if (!response || !isCurrent()) return 'missing'
      if (!response.ok) return 'unreadable'
      const blob = await response.blob()
      if (!isCurrent()) return 'missing'
      // The worker can cache a login page with status 200. Decode bytes as
      // MapLibre does, regardless of the advertised content type.
      try {
        const image = await createImageBitmap(blob.slice(0, blob.size, 'image/png'))
        image.close()
        return 'ready'
      } catch (error) {
        console.warn('A cached public map tile could not be decoded.', error)
        return 'unreadable'
      }
    }))
    for (const result of results) {
      if (result === 'ready') cachedTiles++
      if (result === 'unreadable') unreadable++
    }
  }
  return { cachedTiles, unreadable }
}
