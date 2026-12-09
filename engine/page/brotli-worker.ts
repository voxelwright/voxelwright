// The page's Brotli decode worker (#1113, brotli.ts): the page's stored files are decoded here, off its thread.
import { brotliDecoder, decodeWith } from './brotli.ts'

self.onmessage = async (e: MessageEvent<{ id: number; buf: ArrayBuffer }>) => {
  const { id, buf } = e.data
  try {
    const out = decodeWith(await brotliDecoder(), new Uint8Array(buf))
    ;(self as unknown as Worker).postMessage({ id, buf: out.buffer }, [out.buffer])
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ id, error: err instanceof Error ? err.message : String(err) })
  }
}
