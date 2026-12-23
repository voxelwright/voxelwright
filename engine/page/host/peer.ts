// @ts-nocheck
// SPIKE (#2447, hosting): node-datachannel's place in door.mjs, in a browser Worker. A Worker has no RTCPeerConnection:
// the page makes each one (start.ts), and hands its data channels over (a transferable RTCDataChannel; else a port).
import { PortChannel } from './line.ts'
export const setSctpSettings = () => {}
const all = new Map()
let made = 0, post = () => {}
export const useBroker = (f) => { post = f }
/** What the page says of a peer connection. */
export function heardOfPeer(m) {
  const pc = all.get(m.peer)
  if (!pc) return
  if (m.sdp !== undefined) return pc.answered?.(m.sdp)
  if (m.channel) return handed(pc, m.channel instanceof MessagePort ? new PortChannel(m.label, m.channel) : m.channel)
  if (m.state) { pc.connectionState = m.state; pc.remote = m.remote ?? pc.remote; if (m.most) pc.sctp.maxMessageSize = m.most; pc.dispatchEvent(new Event('connectionstatechange')) }
}
/**
 * A channel handed to a Worker (Chromium 158) says 'connecting' for a moment though it is open, hears messages meanwhile,
 * and sends nothing: so it is shown to the door once it is open, with what it heard till then.
 */
function handed(pc, channel) {
  const early = [], hear = (e) => early.push(e.data)
  channel.binaryType = 'arraybuffer'
  const show = () => {
    channel.removeEventListener('message', hear)
    pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel }))
    channel.dispatchEvent(new Event('open'))
    for (const data of early) channel.dispatchEvent(new MessageEvent('message', { data }))
  }
  channel.addEventListener('message', hear)
  if (channel.readyState === 'open') show(); else channel.addEventListener('open', show, { once: true })
}
export class RTCPeerConnection extends EventTarget {
  id = ++made; iceGatheringState = 'new'; connectionState = 'new'; sctp = { maxMessageSize: 256 << 10 }; remote = null; localDescription = null
  constructor(config) { super(); all.set(this.id, this); post({ peer: this.id, open: { iceServers: config.iceServers } }) }
  async setRemoteDescription(d) { this.offer = d.sdp }
  async createAnswer() { return null }
  async setLocalDescription() {
    const sdp = await new Promise((r) => { this.answered = r; post({ peer: this.id, offer: this.offer }) })
    if (!sdp) throw new Error('the page could not answer')
    this.localDescription = { type: 'answer', sdp }
    this.iceGatheringState = 'complete'
  }
  selectedCandidatePair() { return this.remote ? { remote: { address: this.remote } } : null }
  close() { if (all.delete(this.id)) { this.connectionState = 'closed'; post({ peer: this.id, close: true }) } }
}
