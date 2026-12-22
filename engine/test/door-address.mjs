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
console.log('door-address: ok')
