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
    const bytes = new Uint8Array(await answer.arrayBuffer())
    // (A host that sent it with `Content-Encoding: gzip` has unzipped it already: the bytes are the file's.)
    const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b
    const body = zipped ? new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')) : bytes
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
  }
}

export {}
