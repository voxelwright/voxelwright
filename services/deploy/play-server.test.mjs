import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { caddyFile, caddyHeaders } from './play-server/bundle.mjs'

const read = (name) => readFileSync(new URL(`./play-server/${name}`, import.meta.url), 'utf8')
/** The body of the Caddy site block that opens with `head`. */
const block = (text, head) => { const from = text.indexOf(`\n${head} {\n`); assert.ok(from >= 0, `no block ${head}`); return text.slice(from, text.indexOf('\n}\n', from)).replace(/^\s*#.*$/gm, '') }

test('the page keeps the headers assemble.mjs wrote', () => {
  assert.deepEqual(caddyHeaders("# said\n/*\n  X-Content-Type-Options: nosniff\n  Content-Security-Policy: script-src 'self' https://a.example; object-src 'none'\n/current.json\n  Cache-Control: no-cache\n"), [
    'header X-Content-Type-Options "nosniff"',
    "header Content-Security-Policy \"script-src 'self' https://a.example; object-src 'none'\"",
    'header /current.json Cache-Control "no-cache"',
  ])
  assert.throws(() => caddyHeaders('/*\n  X-Bad: a"b\n'), /cannot carry over/)
  assert.match(caddyFile(read('play.caddy'), '/*\n  X-A: b\n'), /^\theader X-A "b"$/m)
})

test('a stranger cannot register a server beside this one, and collect its password', () => {
  const caddy = read('play.caddy')
  assert.doesNotMatch(block(caddy, 'http://:8792'), /\/host\b/)
  assert.doesNotMatch(block(caddy, '(voxelwright_play_routes)'), /8790|\/host\b/)
  assert.match(block(caddy, 'http://:8792'), /bind 127\.0\.0\.1/)
  const front = read('front.caddy')
  assert.deepEqual([...front.matchAll(/reverse_proxy (\S+)/g)].map((m) => m[1]), ['127.0.0.1:8792'])
  const local = block(caddy, 'http://127.0.0.1:8791')
  assert.match(local, /bind 127\.0\.0\.1/)
  assert.match(local, /\/host\b/)
  assert.match(read('voxelwright-play.service'), /--master http:\/\/127\.0\.0\.1:8791 /)
  assert.match(read('voxelwright-master.service'), /--listen 127\.0\.0\.1:8790 /)
})

test('the limits see each player, not the proxy in front', () => {
  assert.match(read('front.caddy'), /header_up X-Real-IP \{remote_host\}/)
  assert.match(read('voxelwright-master.service'), /--behind-proxy x-real-ip /)
})

test('the server never starts without its password, nor names its private addresses', () => {
  const unit = read('voxelwright-play.service')
  for (const flag of ['--password-file', '--admin-password-file', '--ice-address', '--ice-ports']) assert.ok(unit.includes(`${flag} `), flag)
  assert.match(read('install.sh'), /for f in password admin-password; do\n {2}\[\[ -s /)
})

test('the city\'s files are served to the game server, whose fetch does not ask for Brotli over http', () => {
  assert.doesNotMatch(block(read('play.caddy'), '(voxelwright_play_routes)'), /header Accept-Encoding/)
})
