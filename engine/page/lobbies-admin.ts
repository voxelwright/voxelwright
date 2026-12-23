// What an admin of a server may do in it (#526): who is here and who is banned, its name, its limit, its password, who
// may build. lobbies.ts makes it once the server has said yes to the admin's password, and not before. Names and what
// the server answers are text strangers typed, set as text; a password is in its field and in the request, nowhere else.
import type { Door } from './door.ts'
import { key, line, plain } from './lobbies-parts.ts'

/** How a server is started (guide/multiplayer.md), listed with `master`. */
export const hostCommand = (master: string): string => [
  'cd engine',
  'npm ci && npm run core',
  'node sf/build.mjs',
  'node server.mjs \\',
  '  --world ~/my-world.log \\',
  '  --release dist-sf \\',
  `  --master ${quoted(master)} \\`,
  '  --name "My server" --most 8',
].join('\n')
/** A word for a POSIX shell, in single quotes: whatever it holds is one argument, never a command. */
const quoted = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`

/** What the weather may be told to do, and what is said once it has been. */
const PLANS = [['auto', 'Changes by itself', 'The weather changes by itself now.'], ['clear', 'Clear', 'It is clearing up.'], ['overcast', 'Overcast', 'It is clouding over.'], ['fog', 'Fog', 'The fog is coming in.'], ['rain', 'Rain', 'It is starting to rain.']] as const
/** An hour (0 to 24) as a clock's field has it, and back: null for a field with nothing in it. */
const clockOf = (hour: number) => { const m = Math.round(hour * 60) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }
const hourOf = (clock: string) => { const m = /^(\d\d):(\d\d)/.exec(clock); return m ? Number(m[1]) + Number(m[2]) / 60 : null }

/** An admin's controls, in `sec`. */
export function adminControls(sec: HTMLElement, door: Door, srv: { name: string; about: string; most: number; build: string }, changed: () => void) {
  sec.innerHTML = /* html */ `
    <div class="admin">
      <div class="col">
        <div><h3 id="lobbies-players">Players</h3><ul class="players" aria-labelledby="lobbies-players"></ul><p class="done d-players" role="status"></p></div>
        <div><h3 id="lobbies-bans">Banned</h3><ul class="bans" aria-labelledby="lobbies-bans"></ul><p class="done d-bans" role="status"></p></div>
        <div class="rename"><h3><label for="lobbies-rename">Server name</label></h3>
          <input class="vx-craft-display" id="lobbies-rename" maxlength="48" autocomplete="off">
          <h3><label for="lobbies-about">About</label></h3>
          <div class="key"><input class="vx-craft-display" id="lobbies-about" maxlength="200" autocomplete="off">${key('Rename', 'rename-go')}</div>
          <p class="done d-rename" role="status"></p></div>
      </div>
      <div class="col">
        <div><h3>Who may build</h3>
          <div class="build" role="radiogroup" aria-label="Who may build">
            <label><input type="radio" name="lobbies-build" value="everyone">Everyone</label>
            <label><input type="radio" name="lobbies-build" value="admins">Admins only</label>
          </div><p class="done d-build" role="status"></p></div>
        <div class="sky"><h3><label for="lobbies-hour">Time of day</label></h3>
          <div class="key"><input class="vx-craft-display" id="lobbies-hour" type="time" style="color-scheme: dark">${key('Set', 'hour-go')}</div>
          <h3>Weather</h3>
          <div class="build" role="radiogroup" aria-label="Weather">
            ${PLANS.map(([plan, word]) => `<label><input type="radio" name="lobbies-weather" value="${plan}">${word}</label>`).join('')}
          </div><p class="done d-sky" role="status"></p></div>
        <div><h3><label for="lobbies-most">Player limit</label></h3>
          <div class="key"><input class="vx-craft-display" id="lobbies-most" type="number" min="1" max="64" step="1" inputmode="numeric">${key('Set', 'most-go')}</div><p class="done d-most" role="status"></p></div>
        <div><h3><label for="lobbies-lock">Server password</label></h3>
          <div class="key"><input class="vx-craft-display" id="lobbies-lock" type="password" autocomplete="new-password" spellcheck="false" autocapitalize="off" maxlength="256" data-1p-ignore data-lpignore="true" data-bwignore>${key('Set', 'lock-go')}${key('Clear', 'lock-off')}</div>
          <p class="done d-lock" role="status"></p></div>
        <div><h3><label for="lobbies-say">Say as the server</label></h3>
          <div class="key"><input class="vx-craft-display" id="lobbies-say" maxlength="200" autocomplete="off" enterkeyhint="send">${key('Say', 'say-go')}</div>
          <p class="done d-say" role="status"></p></div>
      </div>
    </div>`
  const $ = <T extends Element>(q: string) => sec.querySelector<T>(q)!
  const done = (cls: string, a: { ok?: true; why?: string }, ok: string) => { line($<HTMLElement>(`.d-${cls}`), a.ok === true ? ok : `Not done: ${plain(a.why ?? 'the server did not say', 160)}.`, a.ok !== true); return a.ok === true }
  const made = (words: string) => { const t = document.createElement('template'); t.innerHTML = key(words, ''); return t.content.firstElementChild as HTMLButtonElement }
  const players = $<HTMLUListElement>('.players'), bans = $<HTMLUListElement>('.bans')
  const named = (n: unknown) => plain(n, 30) || 'someone'
  const who = async () => {
    const a = await door.lobby.who()
    if (a.ok !== true) return void done('players', a, '')
    const list = Array.isArray(a.people) ? (a.people as Record<string, unknown>[]).slice(0, 128) : []
    players.replaceChildren(...list.map((w) => {
      const li = document.createElement('li'), name = document.createElement('span'), id = typeof w.you === 'string' ? w.you : ''
      name.textContent = named(w.name)
      if (id === door.you || w.admin === true) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = id === door.you ? ' (you)' : ' (admin)'; name.append(t) }
      li.append(name)
      if (id && id !== door.you) {
        const kick = made('Kick'), ban = made('Ban')
        for (const [b, word] of [[kick, 'Kick'], [ban, 'Ban']] as const) b.setAttribute('aria-label', `${word} ${named(w.name)}`)
        kick.addEventListener('click', async () => { if (done('players', await door.lobby.kick(id), `${named(w.name)} was kicked.`)) void who() })
        ban.addEventListener('click', async () => { if (done('players', await door.lobby.ban(id), `${named(w.name)} is banned.`)) { void who(); void banned() } })
        li.append(kick, ban)
      }
      return li
    }))
  }
  const banned = async () => {
    const a = await door.lobby.bans()
    if (a.ok !== true) return void done('bans', a, '')
    const list = Array.isArray(a.bans) ? (a.bans as Record<string, unknown>[]).slice(0, 256) : []
    if (!list.length) { const li = document.createElement('li'); li.className = 'none'; const sp = document.createElement('span'); sp.className = 'quiet'; sp.textContent = 'Nobody is banned.'; li.append(sp); bans.replaceChildren(li); return }
    bans.replaceChildren(...list.map((b) => {
      const li = document.createElement('li'), name = document.createElement('span'), id = typeof b.you === 'string' ? b.you : ''
      name.textContent = named(b.name || id)
      const lift = made('Lift')
      lift.setAttribute('aria-label', `Lift the ban on ${named(b.name || id)}`)
      lift.addEventListener('click', async () => { if (done('bans', await door.lobby.unban(id), `The ban on ${named(b.name || id)} is lifted.`)) void banned() })
      li.append(name, lift)
      return li
    }))
  }
  for (const r of sec.querySelectorAll<HTMLInputElement>('input[name=lobbies-build]')) r.addEventListener('change', async () => {
    if (!r.checked) return
    const a = await door.lobby.build(r.value as 'everyone' | 'admins')
    if (done('build', a, r.value === 'admins' ? 'Only admins build now. Walking and talking stay everyone’s.' : 'Everyone builds now.')) { srv.build = r.value; changed() } else for (const x of sec.querySelectorAll<HTMLInputElement>('input[name=lobbies-build]')) x.checked = x.value === srv.build
  })
  const most = $<HTMLInputElement>('#lobbies-most')
  const setMost = async () => { const n = Math.floor(Number(most.value)); const a = await door.lobby.most(n); if (done('most', a, `At most ${n} players now.`)) { srv.most = n; changed() } }
  $<HTMLButtonElement>('.most-go').addEventListener('click', () => void setMost())
  most.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void setMost() } })
  const skyPart = $<HTMLElement>('.sky'), hourIn = $<HTMLInputElement>('#lobbies-hour'), weathers = [...sec.querySelectorAll<HTMLInputElement>('input[name=lobbies-weather]')]
  let plan = ''
  /** What the server says of its sky, shown: its answer is a stranger's. A server from before there was one has none to set. */
  const skyShown = (a: { ok?: true; sky?: unknown }) => {
    const s = a.ok === true && a.sky && typeof a.sky === 'object' ? (a.sky as Record<string, unknown>) : null
    skyPart.hidden = !s
    if (!s) return
    if (typeof s.hour === 'number' && s.hour >= 0 && s.hour <= 24 && document.activeElement !== hourIn) hourIn.value = clockOf(s.hour)
    plan = typeof s.plan === 'string' ? s.plan : ''
    for (const x of weathers) x.checked = x.value === plan
  }
  const setHour = async () => {
    const hour = hourOf(hourIn.value)
    if (hour === null) return line($<HTMLElement>('.d-sky'), 'Type a time first.', true)
    done('sky', await door.lobby.sky({ hour }), `It is ${hourIn.value} for everyone now.`)
  }
  $<HTMLButtonElement>('.hour-go').addEventListener('click', () => void setHour())
  hourIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void setHour() } })
  for (const r of weathers) r.addEventListener('change', async () => {
    const to = PLANS.find(([p]) => p === r.value)
    if (!r.checked || !to) return
    if (done('sky', await door.lobby.sky({ weather: to[0] }), to[2])) plan = to[0]
    for (const x of weathers) x.checked = x.value === plan
  })
  const lock = $<HTMLInputElement>('#lobbies-lock')
  const setLock = async (on: boolean) => {
    const password = on ? lock.value : null
    lock.value = ''
    if (on && !password) { line($<HTMLElement>('.d-lock'), 'Type a password first.', true); lock.focus(); return }
    done('lock', await door.lobby.lock(password), on ? 'The server asks this password of whoever joins next.' : 'The server asks no password now.')
  }
  $<HTMLButtonElement>('.lock-go').addEventListener('click', () => void setLock(true))
  $<HTMLButtonElement>('.lock-off').addEventListener('click', () => void setLock(false))
  lock.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void setLock(true) } })
  const sayIn = $<HTMLInputElement>('#lobbies-say')
  const say = async () => { const text = sayIn.value.trim(); if (!text) { line($<HTMLElement>('.d-say'), 'Type something to say first.', true); return } if (done('say', await door.lobby.say(text), 'Said to everyone here.')) sayIn.value = '' }
  $<HTMLButtonElement>('.say-go').addEventListener('click', () => void say())
  sayIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void say() } })
  const nameIn = $<HTMLInputElement>('#lobbies-rename'), aboutIn = $<HTMLInputElement>('#lobbies-about')
  const rename = async () => {
    const name = nameIn.value.trim()
    if (done('rename', await door.lobby.rename(name, aboutIn.value.trim()), `The server is called ${plain(name, 48)} now.`)) { srv.name = plain(name, 48); srv.about = plain(aboutIn.value, 200); changed() }
  }
  $<HTMLButtonElement>('.rename-go').addEventListener('click', () => void rename())
  return {
    /** No longer seen: a password typed and not set is not kept in its field. */
    hidden() { lock.value = '' },
    shown() {
      for (const x of sec.querySelectorAll<HTMLInputElement>('input[name=lobbies-build]')) x.checked = x.value === srv.build
      most.value = String(srv.most)
      nameIn.value = srv.name; aboutIn.value = srv.about
      for (const d of sec.querySelectorAll<HTMLElement>('.done')) line(d, '')
      void who(); void banned(); void door.lobby.sky().then(skyShown)
      setTimeout(() => sec.querySelector<HTMLElement>('.players button, .most-go')?.focus())
    },
  }
}
