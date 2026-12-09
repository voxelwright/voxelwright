// What the landing sets before the engine's page runs (#708, landing.ts): that it is the landing, and how it reads the
// city's binary files where its host sends them as they are. zahynailo.dev runs no Worker code, and its edge compresses
// text but never a .bay, .far, .bin or .pack, which as they are weigh 6.4 times their Brotli. The landing's folder
// (sf/build.mjs `landing/`) holds each of those gzipped as `<file>.gz` (1.3 times their Brotli); asked for the file,
// this asks for its .gz and hands back the bytes unzipped, so the page's own reads (bay.ts, far.ts) and their checks of
// each file's hash see the file as it is. A .gz that is not there is the file itself, asked for as it is.
//
// Imported by landing.ts ahead of main.ts, so it runs before any module of the page does.
Object.assign(globalThis, { VW_LANDING: true })

const BINARY = /\.(bay|far|bin|pack)$/

async function streamUnzipped(answer: Response): Promise<Response> {
  const headers = { 'Content-Type': 'application/octet-stream' }
  if (!answer.body) return new Response(null, { status: 200, headers })
  // A host that sent `.gz` with `Content-Encoding: gzip` has unzipped the stream on the wire already.
  if (/\bx?-?gzip\b/i.test(answer.headers.get('content-encoding') ?? '')) {
    return new Response(answer.body, { status: 200, headers })
  }
  const reader = answer.body.getReader()
  const head: Uint8Array<ArrayBuffer>[] = []
  let headBytes = 0
  try {
    while (headBytes < 2) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > 0) {
        head.push(value as Uint8Array<ArrayBuffer>)
        headBytes += value.byteLength
      }
    }
  } catch (err) {
    reader.releaseLock()
    throw err
  }
  if (headBytes === 0) {
    reader.releaseLock()
    return new Response(new Uint8Array(0), { status: 200, headers })
  }
  const b0 = head[0][0]
  const b1 = headBytes < 2 ? -1 : head[0].byteLength >= 2 ? head[0][1] : head[1][0]
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const chunk of head) controller.enqueue(chunk)
      head.length = 0
    },
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value as Uint8Array<ArrayBuffer>)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  const body = b0 === 0x1f && b1 === 0x8b ? source.pipeThrough(new DecompressionStream('gzip')) : source
  return new Response(body, { status: 200, headers })
}

if (document.documentElement.dataset.squeezed === 'gzip' && typeof DecompressionStream === 'function') {
  const plain = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (url.origin !== location.origin || !BINARY.test(url.pathname)) return plain(input, init)
    const squeezed = new URL(url)
    squeezed.pathname += '.gz'
    const answer = await plain(squeezed, init)
    if (answer.status === 404) return plain(input, init)
    if (!answer.ok) return answer
    return streamUnzipped(answer)
  }
}

export {}
