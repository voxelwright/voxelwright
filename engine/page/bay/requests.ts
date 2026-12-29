import { fetchStored } from '../stored.ts'

export function createRequests() {
  /**
   * How this context reads what a release names (sf/release.md): `fetch` in a page. The world's process (world.mjs,
   * `hold`) reads files on disk and an address's copies kept on disk with the same calls, through this.
   */
  let get: (url: string | URL, init?: RequestInit) => Promise<Response> = fetchStored
  /** Told of each object of a release that came and passed its checks (the world's process keeps an address's on disk). */
  let passed: (url: string, body: ArrayBuffer) => void = () => {}
  /** How often a tile that does not come is asked for again, how long is waited before the first time again (doubled each time), and how long one attempt may hang before aborting (ms). */
  let tries = 3, wait = 1000, fetchTimeout = 12_000
  /** Sets the per-attempt tile fetch timeout (ms), for checks. */
  const setFetchTimeout = (ms: number) => { fetchTimeout = ms }
  /**
   * A fetch and the read of its body under one time limit (#330): `fetchTimed`'s ends when the headers come, and a body
   * that then stalls held whatever waited on it for good (`share`'s metadata, so a worker never got its tiles' port).
   */
  async function readTimed<T>(url: string | URL, read: (r: Response) => Promise<T> | T, ms = fetchTimeout, request = fetchStored): Promise<T> {
    if (!(ms > 0 && Number.isFinite(ms)) || typeof AbortController !== 'function') return read(await request(url))
    const ac = new AbortController()
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { const err = new Error('fetch timeout'); ac.abort(err); reject(err) }, ms)
      request(url, { signal: ac.signal }).then(read).then(
        (v) => { clearTimeout(timer); resolve(v) },
        (e) => { clearTimeout(timer); reject(e) },
      )
    })
  }

  /**
   * `readTimed` for a big file: it may take as long as it keeps coming, and no longer than `ms` without another piece of
   * it. The buildings of the city are 12 MB, half a minute of a slow link, and a limit on the whole of it never let them in.
   */
  async function readSteady<T>(url: string | URL, read: (r: Response) => Promise<T> | T, { hash, ms = fetchTimeout }: { hash?: string; ms?: number } = {}): Promise<T> {
    const ask = (init?: RequestInit, came?: () => void) => (get === fetchStored ? fetchStored(url, init, hash, came) : get(url, init))
    if (!(ms > 0 && Number.isFinite(ms)) || typeof AbortController !== 'function') return read(await ask())
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        const came = () => { clearTimeout(timer); timer = setTimeout(() => { const err = new Error('fetch timeout'); ac.abort(err); reject(err) }, ms) }
        came()
        ask({ signal: ac.signal }, came).then(read).then(resolve, reject)
      })
    } finally { clearTimeout(timer) }
  }

  function useServer(read: typeof get, onPassed?: typeof passed) {
    get = read
    passed = onPassed ?? passed
    tries = 0
    wait = 250
  }

  return {
    readTimed, readSteady, setFetchTimeout, useServer,
    get usesStore() { return get === fetchStored },
    read: (url: string | URL, init?: RequestInit) => get(url, init),
    passed: (url: string, body: ArrayBuffer) => passed(url, body),
    get fetchTimeout() { return fetchTimeout },
    get tries() { return tries },
    get wait() { return wait },
  }
}

export type Requests = ReturnType<typeof createRequests>
