/**
 * One car decoded ahead of its load (#2269). Uploads are spread over frames, and cars load one after the other, so the
 * next car's files were fetched and decoded only once the car before it was all on the GPU.
 *
 * A decoded car is 20-140 MB in the page, so at most two exist: the one uploading and the one here. A car let go
 * while still in the workers counts until it is out of them, and nothing else starts before that.
 */
export function createReadAhead<T>() {
  let held: { id: string; data: Promise<T | null> } | null = null
  let working = false
  return {
    /** Starts `decode` for `id`, unless this car is held already or another one is still being decoded. */
    start(id: string, decode: () => Promise<T>): void {
      if (held?.id === id || working) return
      working = true
      held = {
        id,
        // A failure is not kept: the load then asks for the files itself and reports what is wrong with them.
        data: decode().catch(() => null).finally(() => { working = false }),
      }
    },
    /** The held car if it is `id`, else null; whatever is held is let go. It resolves by `retry` if the decode failed. */
    take(id: string, retry: () => Promise<T>): Promise<T> | null {
      const mine = held?.id === id ? held.data : null
      held = null
      return mine && mine.then((data) => data ?? retry())
    },
    drop(): void { held = null },
    get id(): string | null { return held?.id ?? null },
  }
}
