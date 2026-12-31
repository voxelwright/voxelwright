/** A car file's bytes over the network: asked for by the decode worker in play, and by the page only while it loads. */
export async function bytesOf(url: string, init: RequestInit): Promise<ArrayBuffer> {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`)
  return response.arrayBuffer()
}

/** Where a car file is, and whether the browser's cache may answer. */
export interface CarFileAddress {
  readonly urls: readonly string[]
  readonly cache: RequestCache
}

/** The bytes from the first address that answers, and which one it was. */
export async function firstAnswer({ urls, cache }: CarFileAddress): Promise<{ bytes: ArrayBuffer; at: number } | { error: string }> {
  let last: unknown = null
  for (const [at, url] of urls.entries()) {
    try {
      return { bytes: await bytesOf(url, { cache }), at }
    } catch (err) {
      last = err
    }
  }
  return { error: last instanceof Error ? last.message : String(last ?? 'no asset URLs') }
}
