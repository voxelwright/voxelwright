// What a dedicated server's answer tells whoever asks to join (#2353): with --ice-address, that address and no other.
// A server with a public address also has private ones (a VPN's, a container bridge's), and without the flag every
// answer names them all to anyone, before any password. No network: the function door.mjs answers through.
//
//   node test/door-address.mjs
import assert from 'node:assert/strict'
import { onlyAddresses } from '../door.mjs'

const line = (n, address, port = 50000 + n) => `a=candidate:${n} 1 UDP 2122317823 ${address} ${port} typ host`
const PUBLIC = '203.0.113.9', SIX = '2001:db8::9', VPN = '100.64.0.7', BRIDGE = '172.17.0.1'
const head = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=ice-ufrag:abcd', 'a=fingerprint:sha-256 AA:BB']
const sdp = [...head, line(1, VPN), line(2, PUBLIC), line(3, BRIDGE), line(4, SIX), 'a=end-of-candidates', ''].join('\r\n')

assert.equal(onlyAddresses(sdp, [PUBLIC]), [...head, line(2, PUBLIC), 'a=end-of-candidates', ''].join('\r\n'), 'the named address stays, every other goes, and nothing else changes')
const both = onlyAddresses(sdp, [PUBLIC, SIX])
assert.ok(both.includes(PUBLIC) && both.includes(SIX) && !both.includes(VPN) && !both.includes(BRIDGE), 'two addresses may be named')
assert.equal(onlyAddresses(sdp, ['203.0.113.90']), null, 'an address the machine does not have leaves nothing to answer with, and is not matched by its start')
// The addresses that are not candidates. libdatachannel's `c=` and `o=` lines name whichever interface came first, and a
// candidate of a STUN server's (srflx) names the private address it was seen from.
const seen = `a=candidate:5 1 UDP 1678769919 ${PUBLIC} 50005 typ srflx raddr ${VPN} rport 50005`
const named = ['v=0', `o=rtc 3767197920 0 IN IP4 ${BRIDGE}`, 's=-', 't=0 0', 'm=application 50001 UDP/DTLS/SCTP webrtc-datachannel', `c=IN IP4 ${VPN}`, `a=rtcp:50001 IN IP4 ${VPN}`, `c=IN IP6 fd00::7`, 'a=ice-ufrag:abcd', seen, ''].join('\r\n')
const said = onlyAddresses(named, [PUBLIC])
for (const secret of [VPN, BRIDGE, 'fd00::7']) assert.ok(!said.includes(secret), `${secret} is told to nobody`)
assert.ok(said.includes('c=IN IP4 0.0.0.0') && said.includes('c=IN IP6 ::') && said.includes(`${PUBLIC} 50005 typ srflx raddr 0.0.0.0`), 'and the lines are still lines')

// The same on what the library really answers with on this machine, whatever its interfaces are.
const { RTCPeerConnection } = await import('node-datachannel/polyfill')
const { networkInterfaces } = await import('node:os')
const mine = [...new Set(Object.values(networkInterfaces()).flat().filter((i) => !i.internal).map((i) => i.address.split('%')[0]))]
const pc = new RTCPeerConnection({ iceServers: [] })
pc.createDataChannel('ctl')
await pc.setLocalDescription(await pc.createOffer())
await new Promise((r) => setTimeout(r, 300))
const whole = pc.localDescription.sdp, first = /a=candidate:\S+ \d+ \S+ \d+ (\S+) /.exec(whole)?.[1]
pc.close()
if (first) {
  const left = onlyAddresses(whole, [first])
  assert.ok(left.includes(first))
  for (const other of mine) if (other !== first) assert.ok(!left.split(/[ \r\n]+/).includes(other), 'an address of this machine that was not named is in its answer')
}
console.log(`door-address: ok (${first ? `and on a real description of a machine with ${mine.length} addresses` : 'no address on this machine for a real one'})`)
process.exit(0)
