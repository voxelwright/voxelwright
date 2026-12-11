// A `Response` that keeps the buffer it is made from, as WebKit's does, for checks that run in Node.
//
// Node and Chrome copy an `ArrayBuffer` or view handed to `new Response(...)` at once; WebKit (every iPhone browser)
// keeps a reference and reads it when the body is read. So code that detaches the buffer right after making the
// Response (`releaseBuffer`, `buf.transfer(0)`) passes in Node and Chrome and hands an iPhone an empty body: that
// is how dev.voxels.world stopped loading on phones on 2026-12-11 (the manifest came back as 0 bytes, so every tile
// ask failed and the loader sat on "Drawing the view"). A check of a path that builds a Response from bytes it owns
// runs under `installWebKitResponse()`, so detaching the bytes too early fails here as it does on the phone.

const isBufferSource = (b) => b instanceof ArrayBuffer || ArrayBuffer.isView(b)

/** The bytes `held` has now: none once its buffer is detached (what WebKit reads then). */
const bytesNow = (held) => {
  const buf = held instanceof ArrayBuffer ? held : held.buffer
  if (buf.detached || buf.byteLength === 0) return new ArrayBuffer(0)
  const view = held instanceof ArrayBuffer ? new Uint8Array(held) : new Uint8Array(buf, held.byteOffset, held.byteLength)
  return view.slice().buffer
}

/** Replaces `globalThis.Response` with one that reads a buffer body when it is consumed; returns the undo. */
export function installWebKitResponse() {
  const Native = globalThis.Response
  class WebKitResponse extends Native {
    #held
    #stream = null
    constructor(body, init) {
      const alias = isBufferSource(body)
      super(alias ? null : body, init)
      if (alias) this.#held = body
    }
    /** The body as a stream, of the bytes the buffer holds when it is first asked for. */
    get body() {
      if (this.#held === undefined) return super.body
      return (this.#stream ??= new Blob([bytesNow(this.#held)]).stream())
    }
    async arrayBuffer() {
      if (this.#held === undefined) return super.arrayBuffer()
      return this.#stream ? new Native(this.#stream).arrayBuffer() : bytesNow(this.#held)
    }
    async bytes() { return new Uint8Array(await this.arrayBuffer()) }
    async text() { return this.#held === undefined ? super.text() : new TextDecoder().decode(await this.arrayBuffer()) }
    async json() { return this.#held === undefined ? super.json() : JSON.parse(await this.text()) }
    async blob() { return this.#held === undefined ? super.blob() : new Blob([await this.arrayBuffer()]) }
  }
  globalThis.Response = WebKitResponse
  return () => { globalThis.Response = Native }
}
