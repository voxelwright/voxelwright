// What a page times to show how far a server is (#2386): a STUN Binding responder (RFC 8489) on a UDP port of the
// dedicated server's own. A browser can send no UDP of its own making, but it asks any STUN server it is given for its
// address, and the time that takes is one round trip to this machine on the path the game will use
// (page/latency.ts). It answers Binding requests only and keeps nothing. An answer (32 bytes to an IPv4 address, 44 to
// an IPv6 one) is a little larger than the 20-byte question, whose sender's address may be made up: the budget is what
// keeps it of no use for sending traffic at someone else (under 9 kB/s in all).
import { createSocket } from 'node:dgram'
import { isIPv4, isIPv6 } from 'node:net'

const COOKIE = 0x2112a442
/** Answers in one second, to one address and in all. A page sends one to three for each look at the list. */
const EACH = 20, ALL = 200

/** Eight groups of an IPv6 address as its 16 bytes. */
function bytes6(address: string): Uint8Array {
  const [a, b] = address.split('%')[0].split('::'), part = (s: string) => (s ? s.split(':').map((h) => parseInt(h, 16)) : [])
  const left = part(a), right = part(b), all = b === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right]
  return Uint8Array.from(all.flatMap((g) => [g >> 8, g & 255]))
}

/** The answer to one datagram from `address`:`port`, or null where it is not a Binding request. */
export function pong(asked: Buffer, address: string, port: number): Buffer | null {
  if (asked.length < 20 || asked.readUInt16BE(0) !== 1 || asked.readUInt32BE(4) !== COOKIE || asked.readUInt16BE(2) !== asked.length - 20 || asked.length % 4) return null
  const v4 = isIPv4(address) ? address : /^::ffff:([\d.]+)$/i.exec(address)?.[1]
  if (!v4 && !isIPv6(address)) return null
  const ip = v4 ? Uint8Array.from(v4.split('.').map(Number)) : bytes6(address)
  const said = Buffer.alloc(24 + 4 + ip.length)
  said.writeUInt16BE(0x0101, 0)
  said.writeUInt16BE(8 + ip.length, 2)
  asked.copy(said, 4, 4, 20)
  // XOR-MAPPED-ADDRESS: the port and the address, each over the cookie and the request's own number.
  said.writeUInt16BE(0x0020, 20)
  said.writeUInt16BE(4 + ip.length, 22)
  said[25] = v4 ? 1 : 2
  said.writeUInt16BE(port ^ (COOKIE >>> 16), 26)
  for (let i = 0; i < ip.length; i++) said[28 + i] = ip[i] ^ asked[4 + i]
  return said
}

/** Answers on `port` (of `address`, or of every IPv4 one the machine has). Resolves once it listens; rejects if it cannot. */
export async function answerPings(port: number, address?: string): Promise<{ port: number; close(): void }> {
  const socket = createSocket(address && !isIPv4(address) ? 'udp6' : 'udp4')
  let second = 0, all = 0
  const each = new Map<string, number>()
  socket.on('message', (asked, from) => {
    const now = Math.floor(performance.now() / 1000)
    if (now !== second) { second = now; all = 0; each.clear() }
    if (all >= ALL) return
    const n = each.get(from.address) ?? 0
    if (n >= EACH) return
    const said = pong(asked, from.address, from.port)
    if (!said) return
    all++
    each.set(from.address, n + 1)
    socket.send(said, from.port, from.address, () => { /* one that could not go is a ping lost */ })
  })
  await new Promise<void>((done, no) => { socket.once('error', no); socket.bind(port, address, () => { socket.off('error', no); done() }) })
  socket.on('error', (e) => console.log(`the ping port: ${e.message}`))
  return { port: socket.address().port, close: () => socket.close() }
}
