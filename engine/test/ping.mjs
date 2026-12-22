// The dedicated server's ping port (ping.mjs, #2386): RFC 5769's own examples byte for byte, nothing said to anything
// that is not a Binding request, one answer to a real datagram, and no more than its budget to one address.
//
//   node test/ping.mjs
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { answerPings, pong } from '../ping.mjs'

const id = Buffer.from('b7e7a701bc34d686fa87dfae', 'hex')
const ask = (more = '', length = more.length / 2) => { const b = Buffer.concat([Buffer.from('000100002112a442', 'hex'), id, Buffer.from(more, 'hex')]); b.writeUInt16BE(length, 2); return b }

// RFC 5769 2.2 and 2.3: 192.0.2.1 and 2001:db8:1234:5678:11:2233:4455:6677, both port 32853.
const v4 = pong(ask(), '192.0.2.1', 32853)
assert.equal(v4.toString('hex'), `0101000c2112a442${id.toString('hex')}002000080001a147e112a643`)
assert.deepEqual(pong(ask(), '::ffff:192.0.2.1', 32853), v4)
const v6 = pong(ask(), '2001:db8:1234:5678:11:2233:4455:6677', 32853)
assert.equal(v6.subarray(24).toString('hex'), '0002a1470113a9faa5d3f179bc25f4b5bed2b9d9')
assert.equal(pong(ask(), '2001:db8::1', 1).length, 44)
assert.ok(pong(ask('8022000461626364'), '192.0.2.1', 1), 'a request with attributes is one')
for (const [what, bad] of [['short', ask().subarray(0, 19)], ['an answer', v4], ['a length that is not its own', ask('00000000', 0)], ['no cookie', Buffer.concat([Buffer.from('0001000000000000', 'hex'), id])], ['words', Buffer.from('hello, is anybody there?')]]) assert.equal(pong(bad, '192.0.2.1', 1), null, what)

const server = await answerPings(0, '127.0.0.1'), page = createSocket('udp4')
let got = 0
page.on('message', (m) => { got++; assert.equal(m.length, 32) })
await new Promise((done) => page.bind(0, '127.0.0.1', done))
const send = (b) => new Promise((done) => page.send(b, server.port, '127.0.0.1', done))
await send(Buffer.from('not one'))
await send(ask())
await new Promise((r) => setTimeout(r, 100))
assert.equal(got, 1)
for (let i = 0; i < 200; i++) await send(ask())
await new Promise((r) => setTimeout(r, 200))
assert.ok(got >= 20 && got <= 61, `${got} answers to 201 requests at once`)
page.close(); server.close()
console.log(`ok: RFC 5769 both ways, five strangers' datagrams unanswered, ${got} answers to a burst of 201`)
