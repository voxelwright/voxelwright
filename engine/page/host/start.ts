// SPIKE (#2447, hosting): this page plays in a world it hosts itself. The world and its door run in Workers
// (host-worker.ts); this page makes the peer connections, which a Worker cannot, and sits in the world as its first
// player over three ports.
import { BASE, where } from '../bay.ts'
import { admitted, base64, keyPair, type Door } from '../door.ts'
import { PROTO, gathered } from '../wire.ts'
import { PortChannel } from './line.ts'

export interface Hosting { lobby: { id: string; code: string; phrase: string | null } | null; at: Record<string, number>; transferred: number; proxied: number; kept: boolean; worker: Worker; peers: Map<number, RTCPeerConnection> }

export async function host(o: { master: string; name: string | null; keep?: boolean; proxy?: boolean }): Promise<Door> {
  const now = () => Math.round(performance.timeOrigin + performance.now())
  const { release } = await where()
  const worker = new Worker(new URL('./host-worker.js', import.meta.url), { type: 'module' })
  const peers = new Map<number, RTCPeerConnection>()
  const hosting: Hosting = (globalThis as unknown as { hosting: Hosting }).hosting = { lobby: null, at: { asked: now() }, transferred: 0, proxied: 0, kept: false, worker, peers }
  const failed = new Promise<never>((_, no) => { worker.onerror = (e) => no(new Error(`the hosted world: ${e.message}`)); worker.addEventListener('message', (e) => { if (e.data.failed) no(new Error(e.data.failed)) }) })
  failed.catch((e) => console.error(String(e)))
  worker.addEventListener('message', (e) => {
    const m = e.data
    if (m.peer) return void broker(m)
    if (m.lobby) { hosting.lobby = m.lobby; hosting.at.link = now(); Object.assign(hosting.at, m.marks) }
    if (m.open) { hosting.kept = m.kept; hosting.at.open = now() }
  })
  async function broker(m: { peer: number; open?: RTCConfiguration; offer?: string; close?: boolean }) {
    if (m.open) {
      const pc = new RTCPeerConnection(m.open)
      peers.set(m.peer, pc)
      pc.ondatachannel = ({ channel }) => {
        // Handed over at once: a channel may be only before anything is sent or heard on it.
        if (!o.proxy) try { worker.postMessage({ peer: m.peer, label: channel.label, channel }, [channel as unknown as Transferable]); hosting.transferred++; return } catch (e) { console.warn(`a channel was not handed over: ${e}`) }
        const { port1, port2 } = new MessageChannel()
        channel.binaryType = 'arraybuffer'
        channel.onmessage = (e) => port1.postMessage(e.data)
        channel.onclose = () => port1.postMessage(null)
        port1.onmessage = (e) => { if (e.data === null) channel.close(); else try { channel.send(e.data) } catch { /* closing */ } }
        const hand = () => worker.postMessage({ peer: m.peer, label: channel.label, channel: port2 }, [port2])
        if (channel.readyState === 'open') hand(); else channel.onopen = hand
        hosting.proxied++
      }
      pc.onconnectionstatechange = () => worker.postMessage({ peer: m.peer, state: pc.connectionState, most: pc.sctp?.maxMessageSize, remote: (pc.sctp?.transport.iceTransport as unknown as { getSelectedCandidatePair?(): { remote?: { address?: string } } })?.getSelectedCandidatePair?.()?.remote?.address })
      return
    }
    const pc = peers.get(m.peer)
    if (m.close) { peers.delete(m.peer); return pc?.close() }
    if (m.offer && pc) {
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: m.offer })
        await pc.setLocalDescription(await pc.createAnswer())
        await gathered(pc, (pc.getConfiguration().iceServers?.length ?? 0) > 0)
        worker.postMessage({ peer: m.peer, sdp: pc.localDescription!.sdp })
      } catch (e) { console.error(`an offer was not answered: ${e}`); worker.postMessage({ peer: m.peer, sdp: null }) }
    }
  }
  const ports = Object.fromEntries(['ctl', 'down', 'up'].map((k) => [k, new MessageChannel()]))
  const ch = Object.fromEntries(Object.entries(ports).map(([k, p]) => [k, new PortChannel(k, p.port1)])) as unknown as { ctl: RTCDataChannel; down: RTCDataChannel; up: RTCDataChannel }
  const local = Object.fromEntries(Object.entries(ports).map(([k, p]) => [k, p.port2]))
  const realm = JSON.parse(document.getElementById('realm')?.textContent || '{}')
  // What the page before this one left of the world it was alone in, and where its player stood (the rig writes it; the button would).
  const left = JSON.parse(sessionStorage.getItem('hosting.left') || 'null') as { edits: { edit: number[]; box: number[] }[]; at: number[]; yaw: number } | null
  const arrive = left ? { at: left.at, yaw: left.yaw, pitch: 0 } : realm.arrive ?? { at: [0, 0, 0], yaw: 0, pitch: 0 }
  worker.postMessage({ start: { seed: left?.edits, master: o.master, name: o.name, keep: o.keep, bay: BASE, pointer: new URL('../sf/current.json', BASE).href, core: new URL('../core.wasm', import.meta.url).href, arrive: { at: arrive.at, yaw: arrive.yaw, pitch: arrive.pitch ?? 0 }, local } }, Object.values(local))
  const keys = await keyPair()
  const welcome = new Promise<Record<string, unknown>>((done, no) => ch.ctl.addEventListener('message', (e) => { const m = JSON.parse((e as MessageEvent).data); if (m.welcome) done(m.welcome); else no(new Error(m.refuse?.why ?? 'no welcome')) }, { once: true }))
  ch.ctl.send(JSON.stringify({ hello: { proto: PROTO, pin: release ?? 'town', name: o.name, key: base64(await crypto.subtle.exportKey('spki', keys.publicKey)), sig: 'the host' } }))
  const w = await Promise.race([welcome, failed])
  hosting.at.in = now()
  const pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 256 << 10 }, connectionState: 'connected', close() {} }) as unknown as RTCPeerConnection
  return admitted(pc, ch, w, release)
}
