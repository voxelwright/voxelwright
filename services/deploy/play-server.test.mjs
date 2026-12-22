import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { HERE } from './play-server/update.mjs'

const read = (name) => readFileSync(new URL(`./play-server/${name}`, import.meta.url), 'utf8')
/** The body of the Caddy site block that opens with `head`. */
const block = (text, head) => { const from = text.indexOf(`\n${head} {\n`); assert.ok(from >= 0, `no block ${head}`); return text.slice(from, text.indexOf('\n}\n', from)).replace(/^\s*#.*$/gm, '') }

test('a stranger cannot register a server beside this one, and collect its password', () => {
  const front = read('front.caddy'), open = block(front, 'https://__MASTER_HOST__')
  assert.deepEqual([...front.matchAll(/reverse_proxy (\S+)/g)].map((m) => m[1]), ['127.0.0.1:8790'], 'the public address goes to the master\'s public listener alone')
  assert.deepEqual([...open.matchAll(/^\t\tpath (.+)$/gm)].map((m) => m[1]), ['/ice /lobbies /lobbies/*'])
  assert.deepEqual([...open.matchAll(/^\t\tmethod (.+)$/gm)].map((m) => m[1]), ['GET OPTIONS', 'POST OPTIONS'], 'and no DELETE, which is the operator\'s')
  assert.match(open, /handle \{\n\t\trespond 404\n/)
  const master = read('voxelwright-master.service')
  assert.match(master, /--listen 127\.0\.0\.1:8790 --hosts-listen 127\.0\.0\.1:8791 /)
  assert.match(read('voxelwright-play.service'), /--master http:\/\/127\.0\.0\.1:8791 /)
})

test('a join\'s address is only a join\'s', () => {
  const said = /path_regexp (\S+)/.exec(read('front.caddy'))[1], re = new RegExp(said)
  for (const yes of ['/lobbies/foggy-pelican-trolley/join', '/lobbies/04PV7Y1CRD0P/join']) assert.match(yes, re)
  for (const no of ['/lobbies/x/join/y', '/lobbies//join', '/lobbies/../host', '/host', '/bans', `/lobbies/${'a'.repeat(49)}/join`]) assert.doesNotMatch(no, re)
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

test('nothing here may take the whole machine, which does other things too', () => {
  for (const unit of ['master', 'play', 'update']) for (const limit of ['MemoryMax', 'CPUQuota', 'TasksMax']) assert.match(read(`voxelwright-${unit}.service`), new RegExp(`^${limit}=\\d`, 'm'), `${unit}: ${limit}`)
})

test('the updater can unpack what it gets', () => {
  // Under it systemd answers openat2() with "not implemented", and the tar of Ubuntu 26.04 opens every file that way.
  assert.doesNotMatch(read('voxelwright-update.service'), /^RestrictSUIDSGID=/m)
})

test('the units, the installer and the updater mean the same folders', () => {
  const unit = read('voxelwright-play.service'), update = read('voxelwright-update.service'), install = read('install.sh')
  assert.ok(unit.includes(`ExecStart=${HERE.root}/server/bin/voxelwright-server `))
  assert.ok(unit.includes(`> ${HERE.running} `))
  assert.ok(unit.includes(`--release ${HERE.site}/current.json `), 'the world stands on the city of the site the updater follows')
  assert.ok(update.includes(`ReadWritePaths=${HERE.root}\n`))
  assert.ok(HERE.state.startsWith(`/var/lib/${/^StateDirectory=(.+)$/m.exec(update)[1]}/`))
  assert.ok(install.includes(`opt=${HERE.root}\n`))
  assert.ok(install.includes('ln -sfn "servers/$version" "$opt/server.new"'))
})
