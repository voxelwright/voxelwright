// SPIKE (#2447, hosting): a data channel that is not one: the same few members of RTCDataChannel over a MessagePort, for
// the host's own page (it sits in its own world without a peer connection), and for a browser that cannot hand a real
// channel to a Worker.
export class PortChannel extends EventTarget {
  readyState: RTCDataChannelState = 'open'
  binaryType: BinaryType = 'arraybuffer'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  readonly label: string
  private port: MessagePort
  constructor(label: string, port: MessagePort) {
    super()
    this.label = label; this.port = port
    port.onmessage = (e: MessageEvent) => {
      if (e.data === null) return this.shut()
      this.dispatchEvent(new MessageEvent('message', { data: e.data }))
    }
  }
  send(v: string | ArrayBuffer | ArrayBufferView) {
    if (this.readyState !== 'open') throw new Error('closed')
    if (typeof v === 'string') return this.port.postMessage(v)
    const b = v instanceof ArrayBuffer ? v.slice(0) : new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength).slice().buffer
    this.port.postMessage(b, [b])
  }
  private shut() { if (this.readyState === 'closed') return; this.readyState = 'closed'; this.dispatchEvent(new Event('close')) }
  close() { if (this.readyState === 'closed') return; this.port.postMessage(null); this.shut() }
}
