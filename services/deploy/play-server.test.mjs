import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HERE } from './play-server/update.ts'

const read = (name) => readFileSync(new URL(`./play-server/${name}`, import.meta.url), 'utf8')
/** The body of the Caddy site block that opens with `head`. */
const block = (text, head) => { const from = text.indexOf(`\n${head} {\n`); assert.ok(from >= 0, `no block ${head}`); return text.slice(from, text.indexOf('\n}\n', from)).replace(/^\s*#.*$/gm, '') }
/** What install.sh makes of front.caddy, by its own lines, and the flags for pages it leaves the master, with this given as --page-origins (and --host). */
function installed(origins = /^PLAY_PAGE_ORIGINS='(.*)'$/m.exec(read('install.sh'))[1], host = '') {
  const install = read('install.sh'), kept = mkdtempSync(join(tmpdir(), 'voxelwright-front-'))
  const makes = install.slice(install.indexOf('\nsed "s/__MASTER_HOST__/'), install.indexOf('\ngrep -vxF "import $route"')), flags = /^printf 'PLAY_PAGES=.*$/m.exec(install)[0]
  try {
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${makes}\n${flags}`], { env: { ...process.env, here: fileURLToPath(new URL('./play-server', import.meta.url)), kept, etc: kept, phrase: 'foggy-pelican-trolley', PLAY_MASTER_HOST: 'master.example', PLAY_HOST: host, PLAY_ADDRESS: '203.0.113.9', PLAY_PING_PORT: '50032', PLAY_PAGE_ORIGINS: origins } })
    const route = readFileSync(join(kept, 'route'), 'utf8')
    return { route, front: `\n${route}`, env: readFileSync(join(kept, 'env'), 'utf8') }
  } finally { rmSync(kept, { recursive: true, force: true }) }
}

test('no page can host a game through this master until the owner says so', () => {
  const shut = installed(), paths = (front) => [...block(front, 'https://master.example').matchAll(/^\t\tpath (.+)$/gm)].map((m) => m[1])
  assert.deepEqual(paths(shut.front), ['/ice /lobbies /lobbies/*'], 'as shipped, its address is not there')
  assert.doesNotMatch(shut.front, /__|\/host\/page/)
  assert.equal(shut.env, 'PLAY_PAGES=""\n', 'and the master is given no origin')
  // One option opens both, and nothing else with them.
  const open = installed('https://game.example https://dev.game.example')
  assert.deepEqual(paths(open.front), ['/ice /lobbies /lobbies/*', '/host/page'])
  assert.doesNotMatch(open.front, /__/)
  assert.equal(open.env, 'PLAY_PAGES="--page-origin https://game.example --page-origin https://dev.game.example --page-ice stun:203.0.113.9:50032"\n', 'with the ping port for two homes to find each other by')
  const master = read('voxelwright-master.service')
  assert.match(master, /^ExecStart=(.*\\\n)*.* \$PLAY_PAGES$/m, 'a word of its own, which systemd leaves out when it is empty')
  assert.match(master, /^EnvironmentFile=\/etc\/voxelwright-play\/env$/m)
  assert.doesNotMatch(master, /--page-origin /)
  // Twice 200 games' lines and every connection, each a file: they fit in what the unit may open.
  assert.ok(Number(/^LimitNOFILE=(\d+)$/m.exec(master)[1]) > 2 * 200 + Number(/--max-connections (\d+)/.exec(master)[1]) + 32)
  const asked = /\[\[ \$PLAY_PAGE_ORIGINS =~ (\S+( \S+)*?) \]\]/.exec(read('install.sh'))[1]
  const taken = (v) => { try { execFileSync('bash', ['-c', `[[ $v =~ ${asked} ]]`], { env: { v } }); return true } catch { return false } }
  for (const yes of ['', 'https://game.example', 'https://game.example https://dev.game.example']) assert.equal(taken(yes), true, yes)
  for (const no of ['*', 'http://game.example', 'https://game.example/', 'https://game.example --listen 0.0.0.0:80', 'https://a.example"', '$(id)']) assert.equal(taken(no), false, no)
})

test('with no page let in, the public route is the one that is out there already, to the byte', () => {
  // install.sh touches the public Caddy only where this differs, and a Caddy whose unit has no reload is restarted for it,
  // with whatever else it serves. So a change here is one to make on purpose: these are the route's sums before pages.
  const sum = (host) => createHash('sha256').update(installed('', host).route).digest('hex')
  assert.equal(sum(''), 'acbae822c673622ffaaecb85b0361c26f5759835ea7852adceb7d4806ac29d31')
  assert.equal(sum('play.example'), '96275d34104583748846a0a0f43e61bc613071a800231483d349aacdc1a0b3e2')
})

test('a stranger cannot register a server beside this one, and collect its password', () => {
  const front = installed().front.replaceAll('master.example', '__MASTER_HOST__'), open = block(front, 'https://__MASTER_HOST__')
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
  for (const yes of ['/lobbies/foggy-pelican-trolley/join', '/lobbies/04PV7Y1CRD0P/join', `/lobbies/${'a'.repeat(48)}/join`]) assert.match(yes, re)
  for (const no of ['/lobbies/x/join/y', '/lobbies//join', '/lobbies/../host', '/host', '/bans', `/lobbies/${'a'.repeat(49)}/join`]) assert.doesNotMatch(no, re)
})

test('the limits see each player, not the proxy in front', () => {
  assert.match(read('front.caddy'), /header_up X-Real-IP \{remote_host\}/)
  assert.match(read('voxelwright-master.service'), /--behind-proxy x-real-ip /)
})

test('the server never starts without its password, nor names its private addresses', () => {
  const unit = read('voxelwright-play.service')
  for (const flag of ['--password-file', '--admin-password-file', '--ice-address', '--ice-ports']) assert.ok(unit.includes(`${flag} `), flag)
  assert.match(read('install.sh'), /for f in password admin-password; do \[\[ -s \$etc\/\$f \]\] \|\| \{ .*exit 2; \}; done/)
})

test('nothing here may take the whole machine, which does other things too', () => {
  for (const unit of ['master', 'play', 'update']) for (const limit of ['MemoryMax', 'CPUQuota', 'TasksMax']) assert.match(read(`voxelwright-${unit}.service`), new RegExp(`^${limit}=\\d`, 'm'), `${unit}: ${limit}`)
})

test('the updater can unpack what it gets', () => {
  // Under it systemd answers openat2() with "not implemented", and the tar of Ubuntu 26.04 opens every file that way.
  assert.doesNotMatch(read('voxelwright-update.service'), /^RestrictSUIDSGID=/m)
})

test('nothing that came over the net runs as root, or looks after itself', () => {
  const run = Object.fromEntries(['master', 'play', 'update'].map((u) => [u, read(`voxelwright-${u}.service`)]))
  assert.match(run.master, /^DynamicUser=true$/m)
  assert.match(run.play, /^User=vwplay$/m)
  assert.match(run.update, /^User=vwupdate$/m)
  assert.ok(run.update.includes(`ReadWritePaths=${HERE.servers}\n`), 'the updater writes the folder of versions alone')
  // Whoever could write what starts, watches or replaces a version could keep a bad one in place.
  const ops = HERE.servers.replace(/servers$/, 'ops')
  assert.ok(run.play.includes(`\nExecStart=${ops}/node ${ops}/run.ts `))
  assert.ok(run.update.includes(`\nExecStart=${ops}/node ${ops}/update.ts\n`))
  for (const unit of Object.values(run)) assert.match(unit, /^NoNewPrivileges=true$/m)
  const install = read('install.sh')
  assert.match(install, /install -d -m 0755 -o vwupdate -g vwupdate "\$servers"/)
  assert.match(install, /install -d -m 0755 "\$opt" "\$opt\/master" "\$opt\/ops"/)
  // Root following a name in a folder another user owns could be led anywhere.
  for (const line of install.split('\n')) if (/(^|[\s;&])(mv|cp|ln|mkdir|tar|chown|chmod|rm)\s[^|]*\$(\{servers|servers)/.test(line) && !line.trim().startsWith('#')) assert.match(line, /\bas (rm|mv|mkdir|ln|tar)\b|else rm -f "\$\{servers:\?\}\/live"|readlink/, line)
})

test('the installer ends well only where all of it worked', () => {
  const install = read('install.sh')
  // `a && b` alone on a line goes on when `a` fails, whatever `set -e` says.
  for (const line of install.split('\n')) if (/^\s*(as |install |mv |ln |cp |systemctl )[^#]* && /.test(line)) assert.fail(line)
  assert.match(install, /if \[\[ \$list == 000 \]\]; then .*exit 1; fi/, 'a master nobody can reach is not installed')
  assert.match(install, /if \[\[ \$code != 000 && \$code != 5\* \]\]; then echo "\$scheme \$host \$port \$code"/, 'a site beside it is held to what it answered before')
  assert.match(install, /phrase=\$\(as "\$opt\/ops\/node"/, 'what others write is not read as root')
  assert.ok(install.indexOf('systemctl start voxelwright-update.timer') < install.indexOf('\nfinished=1\n') && install.indexOf('\nfinished=1\n') < install.lastIndexOf('.old"'), 'the way back stays until the end')
  assert.ok(install.indexOf('\nsystemctl stop voxelwright-update.timer voxelwright-update.service') < install.lastIndexOf('\nlive=$(readlink'), 'what is in place is read once the updater can no longer change it')
  const refused = /grep -E "([^"]+)" \|\| true/.exec(install)[1].replace('${PLAY_PORTS/-/:}', '50000:50031').replace('$PLAY_PING_PORT', '50032'), against = (rule) => new RegExp(refused).test(rule)
  for (const rule of ['ufw deny to 203.0.113.9 port 50000:50031 proto udp', 'ufw reject 50032/udp', 'ufw limit in on eth0 to any port 50032 proto udp']) assert.equal(against(rule), true, `${rule}: somebody else's to change`)
  for (const rule of ["ufw allow to 203.0.113.9 port 50000:50031 proto udp comment 'voxelwright play'", 'ufw deny 150032/udp', 'ufw deny 22']) assert.equal(against(rule), false, rule)
})

test('what the units and the installer start is what the bundle brings, and the old names go last', () => {
  const install = read('install.sh'), bundle = read('bundle.ts'), units = ['play', 'update'].map((u) => read(`voxelwright-${u}.service`)).join('\n')
  const brought = (to) => [...new RegExp(`for \\(const f of \\[(.*)\\]\\) cpSync\\(join\\(here, f\\), join\\(out, ${to}f\\)\\)`).exec(bundle)[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  const last = install.slice(install.indexOf('\nstarts=$(systemctl show')), before = install.slice(0, install.indexOf('\nstarts=$(systemctl show'))
  const started = [...`${units}\n${before}`.matchAll(/\/ops\/([\w-]+\.m?[jt]s)\b/g)].map((m) => m[1])
  assert.deepEqual([...new Set(started)].sort(), brought("'ops', ").sort())
  for (const [, f] of before.matchAll(/"\$here\/([\w-]+\.m?[jt]s)"/g)) assert.ok(brought('').includes(f), f)
  // The new files, then the units that name them, then the old files: nothing ever names one that is not there.
  const order = ['install -m 0644 "$here"/ops/* "$opt/ops/"', 'install -m 0644 "$here"/units/* "$units/"', '\nsystemctl daemon-reload\n', '\nfinished=1\n', '\nstarts=$(systemctl show'].map((line) => install.indexOf(line))
  assert.deepEqual(order, order.toSorted((a, b) => a - b))
  assert.ok(order[0] > 0)
  // Its last lines, with a systemctl that says what the units start.
  const kept = (exec) => {
    const opt = mkdtempSync(join(tmpdir(), 'voxelwright-ops-'))
    try {
      mkdirSync(join(opt, 'ops'))
      for (const f of ['node', 'run.mjs', 'update.mjs', 'run.ts', 'update.ts']) writeFileSync(join(opt, 'ops', f), '')
      execFileSync('bash', ['-euo', 'pipefail', '-c', `systemctl() { echo "${exec}"; }\n${last.slice(0, last.indexOf('\necho "up: '))}`], { env: { ...process.env, opt }, stdio: ['ignore', 'ignore', 'ignore'] })
      return readdirSync(join(opt, 'ops')).sort()
    } finally { rmSync(opt, { recursive: true, force: true }) }
  }
  assert.deepEqual(kept('$opt/ops/node $opt/ops/run.ts --world w; $opt/ops/node $opt/ops/update.ts'), ['node', 'run.ts', 'update.ts'])
  assert.deepEqual(kept('$opt/ops/node $opt/ops/run.mjs --world w; $opt/ops/node $opt/ops/update.ts'), ['node', 'run.mjs', 'run.ts', 'update.mjs', 'update.ts'], 'a drop-in that names the old one still starts')
})

test('the walls stand before anything strangers reach, and let through what is needed', () => {
  for (const unit of ['master', 'play', 'update']) { assert.match(read(`voxelwright-${unit}.service`), /^Requires=voxelwright-walls\.service$/m, unit); assert.match(read(`voxelwright-${unit}.service`), /^After=.*voxelwright-walls\.service/m, unit) }
  const walls = read('walls.nft')
  assert.match(walls, /dport 8790 meta skuid != \{ root, __FRONT_USER__ \} reject/, 'only the public Caddy names callers to the master')
  for (const port of [8791, 5747]) assert.match(walls, new RegExp(`dport ${port} meta skuid != \\{ root, vwplay, vwupdate \\} reject`), `${port}`)
  for (const net of ['10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7', 'fe80::/10']) assert.ok(walls.includes(net), net)
  assert.match(read('voxelwright-master.service'), /^IPAddressDeny=any\nIPAddressAllow=localhost$/m)
})

test('every secret is root\'s alone, whenever it was made', () => {
  assert.match(read('install.sh'), /for f in password admin-password phrase-key; do chown root:root "\$etc\/\$f"; chmod 0600 "\$etc\/\$f"; done/)
})

test('the units, the installer and the updater mean the same folders', () => {
  const unit = read('voxelwright-play.service'), update = read('voxelwright-update.service'), install = read('install.sh')
  assert.ok(unit.includes(`--release ${HERE.site}/current.json `), 'the world stands on the city of the site the updater follows')
  assert.ok(HERE.running.startsWith(`/run/${/^RuntimeDirectory=(.+)$/m.exec(unit)[1]}/`))
  assert.match(unit, /^RuntimeDirectoryPreserve=restart$/m)
  assert.ok(HERE.state.startsWith(`/var/lib/${/^StateDirectory=(.+)$/m.exec(update)[1]}/`))
  assert.ok(install.includes(` servers=${HERE.servers}\n`) && install.includes(` looked=${HERE.state}\n`))
  assert.equal(HERE.live, `${HERE.servers}/live`)
  assert.match(install, /as mv -T "\$servers\/live\.new" "\$servers\/live"/)
})

test('a deploy publishes its server where the updater looks for it', () => {
  const flow = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8'), packages = readFileSync(new URL('../../scripts/packages.ts', import.meta.url), 'utf8')
  const tag = HERE.offers.split('/').at(-1)
  assert.ok(flow.includes(`gh release upload ${tag} server/*.json --clobber`))
  assert.ok(flow.indexOf(`gh release upload ${tag} server/*.tar.gz`) < flow.indexOf(`gh release upload ${tag} server/*.json`), 'the archive before the file that names it')
  assert.ok(packages.includes('join(OUT, `voxelwright-server-${version}-${p}.json`)'), 'each by its commit: the site can go back to an earlier one')
  assert.ok(packages.includes("core: readFileSync(join(engine, 'page', 'core.wasm'))") && packages.includes('JSON.stringify(offerOf(version, PROTO, one, one.core))'), 'and says which core is in it')
})

test('the packaged server holds server.ts and the small server.mjs that runs it, and the same files under other names (#2877)', async (t) => {
  const { serverFiles } = await import('../../scripts/packages.ts')
  const engine = fileURLToPath(new URL('../../engine', import.meta.url)), was = serverFiles()
  assert.ok(was.includes('server.ts'), 'the server itself')
  assert.ok(was.includes('server.mjs'), 'the name an updater from before the rename looks for')
  assert.match(readFileSync(join(engine, 'server.mjs'), 'utf8'), /^await import\('\.\/server\.ts'\)$/m, 'which only runs it')
  /** The files of an engine that holds these alone, each under the name `named` gives it. */
  const filesOf = (held, named = (f) => f) => {
    const dir = mkdtempSync(join(tmpdir(), 'vw-packages-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    for (const f of held) {
      if (f === 'page/core.wasm' || f === 'page/brotli.wasm') continue
      mkdirSync(dirname(join(dir, named(f))), { recursive: true })
      copyFileSync(join(engine, f), join(dir, named(f)))
    }
    return serverFiles(dir, new Set(held.map(named)))
  }
  // Once no updater needs the small file and it is deleted, the server is packed from server.ts, and nothing else goes.
  const without = was.filter((f) => f !== 'server.mjs')
  assert.deepEqual(filesOf(without), without)
  // A plugin's world is found under either extension.
  const older = (f) => f.replace(/^(plugins\/[^/]+\/world)\.ts$/, '$1.mjs')
  assert.ok(was.some((f) => older(f) !== f), 'something has another name')
  assert.deepEqual(filesOf(was, older), was.map(older).sort())
})

test("the city's cache keys still hash a module renamed to TypeScript (#2877)", () => {
  const flow = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8')
  for (const line of flow.split('\n').filter((l) => /key: sf-(br|landing)-/.test(l))) {
    for (const [, name] of line.matchAll(/(?<!!)'([\w./-]+)\.mjs'/g)) assert.ok(line.includes(`'${name}.ts'`), `${name}.ts is hashed beside ${name}.mjs`)
  }
  assert.ok(flow.includes("'services/site/lib/egg-overlay.*s'"), 'egg-overlay under either extension')
})
