// Servers (#526, #2386): the list a master server keeps, the card that joins one, being in one, and coming back to one
// whose line dropped. Fetched the first time it is needed (the Servers key, a join under way, a page in a server):
// nothing of it is in the bytes before then.
//
// A join loads the page again. Everything this page builds round the world it is in (main.ts: the mover, presence,
// the person, the realms) is built once, at the start, by whether it is its own world or one reached through a door. So
// the chosen server goes into a ticket this tab keeps (join-link.ts) that the page takes as it starts. A friend's link
// (`/foggy-pelican-trolley`, local.ts `JOIN`) needs no ticket: it is the address. Either way `arrive` does the joining:
// straight in where nothing has to be asked, a card for a name or a password where it has. The password never goes in
// the ticket: it is typed once the page has started again, given to the door's hello (door.ts `enter`) and dropped.
//
// What holds:
//   - A server's name and about, a player's name and what a server says are text strangers typed: set as text
//     (`textContent`, never markup, never a link), cut to a length, everywhere they are shown, a key's name included.
//   - A password is in its own field while it is typed, in the hello, and nowhere else: not the address, the DOM's text,
//     storage, a log or an error. The admin's the same, in `admin()`.
//   - Admin controls are built once the server has said yes to the admin's password, and not before.
//   - The list holds at most ROWS_MOST rows; it is asked at most every QUIET ms while open and seen, and waits as long
//     as the master says (429, Retry-After). How far a server is (latency.ts) is never waited for.
//   - The console hears only the keys pressed in it, and those are its own while the game loads as well: the loading
//     page keeps every other for itself (loading.html).
//   - A join given up is over: what it was asking is hung up on, and no card, line or page load comes of it later.
import { applyHardwareBuild, HARDWARE_BUILD_EVENT } from '../kit/src/core/hardware-theme.js'
import { where } from './bay.ts'
import { readDirectorCommand, seatRole, type DirectorCommand, type SeatRole } from './connect.ts'
import { asked, enter, notice, Refused, unless, type Door, type Why } from './door.ts'
import { bindFace, faceMarkup } from './face-chooser.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import { awayFrom, dropTicket, forget, isCode, isPhrase, joinOf, keepName, keptName, knows, leaveTicket, linkText, linkTo, remember } from './join-link.ts'
import { nearest } from './latency.ts'
import { key, legend, line, LOBBIES_CSS, plain } from './lobbies-parts.ts'
import { LOCAL } from './local.ts'
import { shareGame } from './pwa-play.ts'
import { bindApertureScrollbar } from './settings-console.ts'
import { legends } from './typeface.ts'

/** The most rows the list holds: the master's pages (of its own size) asked for one after another until then. */
const ROWS_MOST = 1000
/** How often the list is asked again while it is open and seen, ms. */
const QUIET = 30_000
/** How often who is here is asked while in a server, ms. */
const PEOPLE_EVERY = 4000
/** A server that is updating, full or not found is looked for again every so often, for so long, ms. */
const LOOK_EVERY = 4000, LOOK_FOR = 4 * 60_000
/** A join that needs nothing asked shows no card unless it takes this long, ms. */
const UNSEEN = 1500

/** A server as the master lists it, read. */
interface Row { id: string; name: string; about: string; players: number; most: number; locked: boolean; pin: string; phrase: string | null; ping: string | null }
interface No { why: Why; wait: number }
export interface Seam { requestedSeat?: SeatRole; master: string; hud: Pick<Hud, 'notice'>; input: Pick<Input, 'push' | 'always'>; door: Door | null }
type View = 'list' | 'card' | 'here' | 'admin' | 'host' | 'out'

/** The master's address as this page may use it: http or https, no credentials, or null (the preview takes it from the address, local.ts). */
const masterOf = (master: string) => { const u = URL.parse(master); return u && (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? u.href.replace(/\/$/, '') : null }
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const coarse = () => matchMedia('(pointer: coarse)').matches
/** The release this page draws, as a server's record names it. */
const release = () => where().then((w) => w.release ?? 'town')
const fullOf = (r: Row) => r.most > 0 && r.players >= r.most
const count = (r: { players: number; most: number }) => `${r.players} of ${r.most}`
const far = (ms: number | null | undefined) => (ms === undefined ? '' : ms === null ? '–' : `${ms} ms`)
const LOCK = '<svg viewBox="0 0 13 16" fill="currentColor" aria-hidden="true"><path d="M6.5 0A3.7 3.7 0 0 0 2.8 3.7V6H1.6C.7 6 0 6.7 0 7.6v6.8c0 .9.7 1.6 1.6 1.6h9.8c.9 0 1.6-.7 1.6-1.6V7.6c0-.9-.7-1.6-1.6-1.6h-1.2V3.7A3.7 3.7 0 0 0 6.5 0Zm0 1.7c1.1 0 2 .9 2 2V6h-4V3.7c0-1.1.9-2 2-2Z"/></svg>'
const CROSS = '<svg viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m3 3 9 9m0-9-9 9"/></svg>'
const ROUND = '<svg viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 7.5A5.5 5.5 0 1 1 11.2 3.4M13 1.6v2.9h-2.9"/></svg>'

// ── The master ────────────────────────────────────────────────────────────

function rowOf(v: unknown): Row | null {
  const l = v as Record<string, unknown> | null
  if (!l || typeof l !== 'object' || typeof l.id !== 'string' || !/^[0-9A-Za-z]{1,32}$/.test(l.id) || typeof l.pin !== 'string') return null
  const n = (x: unknown) => Math.max(0, Math.floor(Number(x)) || 0)
  return { id: l.id, name: plain(l.name, 48) || 'A server', about: plain(l.about, 120), players: n(l.players), most: n(l.most), locked: l.locked === true, pin: l.pin, phrase: isPhrase(l.phrase) ? l.phrase : null, ping: typeof l.ping === 'string' ? l.ping : null }
}
const no = (why: Why, r?: Response): No => ({ why, wait: Math.min(600, Number(r?.headers.get('Retry-After')) || (why === 'slow' ? 60 : 0)) })

/** One question to the master, answered or refused. */
async function ask(master: string, path: string, signal: AbortSignal): Promise<Record<string, unknown> | No> {
  const base = masterOf(master)
  if (!base) return no('master')
  try {
    const r = await fetch(`${base}${path}`, { credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
    if (r.status === 429 || r.status === 403) return no('slow', r)
    if (r.status === 404) return no('gone')
    return r.ok ? await asked(r) : no('master')
  } catch { return no('master') }
}
const refused = (v: object): v is No => 'why' in v && 'wait' in v

/** Every server the master lists, whatever release it is on: every page of it to ROWS_MOST rows. */
async function listed(master: string, signal: AbortSignal): Promise<{ rows: Row[]; hosting: boolean } | No> {
  const rows = new Map<string, Row>(), cursors = new Set<string>()
  let hosting = false
  // Never a cursor twice, and no more pages than the rows could fill at the master's own size of one (guide/master.md:
  // 200): a master that says there is more for ever is asked no further.
  for (let after = '', pages = 0; pages <= Math.ceil(ROWS_MOST / 200) + 1; pages++) {
    const v = await ask(master, `/lobbies${after ? `?after=${encodeURIComponent(after)}` : ''}`, signal)
    if (refused(v)) return v
    if (!Array.isArray(v.lobbies)) return no('master')
    hosting = v.hosting === true
    for (const l of v.lobbies) { const row = rowOf(l); if (row && rows.size < ROWS_MOST) rows.set(row.id, row) }
    after = typeof v.next === 'string' ? v.next.slice(0, 64) : ''
    if (!after || cursors.has(after) || rows.size >= ROWS_MOST) break
    cursors.add(after)
  }
  return { rows: [...rows.values()], hosting }
}
/** One server, by its phrase, id or code. */
async function lookup(master: string, server: string, signal: AbortSignal): Promise<Row | No> {
  const v = await ask(master, `/lobbies/${encodeURIComponent(server)}`, signal)
  return refused(v) ? v : rowOf(v) ?? no('master')
}

/** The page again, once for each release, where this site now serves the release a server has moved to: then it is this page that is behind. */
async function renewed(pin: string): Promise<boolean> {
  if (!LOCAL?.release) return false
  try {
    if (sessionStorage.getItem('village.renewed') === pin) return false
    const v = await (await fetch(new URL(LOCAL.release, location.href), { cache: 'no-store', signal: AbortSignal.timeout(8000) })).json() as { release?: unknown }
    if (v?.release !== pin) return false
    sessionStorage.setItem('village.renewed', pin)
    return true
  } catch { return false }
}

// ── The console ───────────────────────────────────────────────────────────

let panel: ReturnType<typeof build> | null = null
let seam: Seam | null = null
/** The server this page is in, as it was joined: what it is looked up by to come back. */
let joinedAs: { server: string; name: string } | null = null
/** What a door joined as the page started said before its room was up (main.ts builds the world in between): told it then. */
const early: { gone: [string, boolean] | null; told: string[] } = { gone: null, told: [] }

/** The console, once: the dialog with each of its views. */
function build() {
  let sheet = document.querySelector<HTMLLinkElement>('link[href$="voxelmorphism.css"]')
  if (!sheet) {
    sheet = document.createElement('link')
    sheet.rel = 'stylesheet'; sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
    document.head.append(sheet)
    legends()
    document.documentElement.dataset.vxLook = 'lit'
  }
  const style = document.createElement('style')
  style.textContent = LOBBIES_CSS
  document.head.append(style)
  const field = 'spellcheck="false" autocapitalize="off" autocorrect="off" data-1p-ignore data-lpignore="true" data-bwignore'
  const d = document.createElement('dialog')
  d.id = 'lobbies'
  d.dataset.vxSurface = 'hardware'
  d.setAttribute('aria-labelledby', 'lobbies-h')
  d.innerHTML = /* html */ `
    <div class="case vx-craft-cheeks" data-vx-hw="none">
      <header class="top"><h2 id="lobbies-h"></h2>${key(coarse() ? ROUND : 'Refresh', 'refresh', { corner: 'R', label: 'Refresh' })}${key(CROSS, 'k-close', { corner: 'Esc', label: 'Close' })}</header>
      <div class="views">
        <section data-view="list" class="cut">
          <form class="rows-form" id="lobbies-rows"><div class="vx-craft-aperture"><div class="rows" role="radiogroup" aria-label="Servers"></div><div class="rail" aria-hidden="true"><i></i></div></div></form>
          <p class="line list-line" role="status"></p>
          <form class="find cut"><input class="vx-craft-display" id="lobbies-phrase" aria-label="Enter a phrase or link" placeholder="Enter a phrase or link" maxlength="300" autocomplete="off" ${field} enterkeyhint="go">${key('Go', 'by-code', { submit: true })}<button class="plain k-host" type="button" hidden>Host a server</button></form>
          <div class="join-foot cut">${key('Join', 'k-join', { corner: 'Enter', main: true })}</div>
        </section>
        <section data-view="card"><form class="card-form">
          <h2 class="to"></h2><p class="about"></p>
          <div class="readout vx-craft-display"><span class="of"></span><span class="ms"></span></div>
          <div class="fields cut">
            <div class="nm-field">${faceMarkup((words, cls, label) => key(words, cls, { label }))}<label for="lobbies-name">Player name</label><input class="vx-craft-display" id="lobbies-name" placeholder="Your name" maxlength="24" autocomplete="nickname" spellcheck="false" autocapitalize="off" enterkeyhint="go"></div>
            <div class="pw"><label for="lobbies-pw">Password</label><input class="vx-craft-display" id="lobbies-pw" type="password" placeholder="Enter password" maxlength="256" autocomplete="off" ${field} enterkeyhint="go" aria-describedby="lobbies-pw-line"><p class="line join-line pw-line" id="lobbies-pw-line" role="status"></p></div>
          </div>
          <p class="line join-line card-line" role="status"></p>
          <div class="foot">${key('Servers', 'k-list', { corner: 'Esc' })}${key('Join', 'k-go wide', { corner: 'Enter', main: true, submit: true })}</div>
        </form></section>
        <section data-view="here">
          <div class="part cut invite"><h3>Invite friends</h3>
            <button class="phrase vx-craft-display" type="button"><b></b><span class="link"></span><span class="is-full"></span></button>
            <div class="give"></div></div>
          <div class="part cut roster"><div class="who-head"><h3 id="lobbies-who">Players</h3><span class="count"></span></div><ul class="people vx-craft-display" aria-labelledby="lobbies-who"></ul></div>
          <p class="told" role="status"></p>
          <div class="part cut am" hidden><h3><label for="lobbies-admin">Admin password</label></h3>
            <div class="key"><input class="vx-craft-display" id="lobbies-admin" type="password" autocomplete="off" ${field} enterkeyhint="go">${key('OK', 'am-go')}</div>
            <p class="done am-done" role="status"></p></div>
          <div class="last cut">${key('Leave server', 'k-leave')}<button class="plain k-admin" type="button" hidden>Admin</button></div>
        </section>
        <section data-view="admin" class="cut"></section>
        <section data-view="host" class="cut"><p>Others reach a server on your own machine straight over WebRTC, and whoever joins sees your address.</p><pre class="cmd vx-craft-display" tabindex="0" aria-label="The command that starts a server"></pre><div class="give">${key('Back', 'k-back')}${key('Copy', 'k-copy', { main: true })}</div></section>
        <section data-view="out"><h2 class="to out-to"></h2><p class="line out-line" role="status"></p>
          <div class="foot">${key('Leave server', 'k-home wide')}${key('Reconnect', 'k-again wide', { main: true })}</div></section>
      </div>
    </div>`
  document.body.append(d)
  const $ = <T extends Element = HTMLElement>(s: string) => d.querySelector<T>(s)!
  const shell = $('.case')

  const finish = () => { applyHardwareBuild(d) }
  finish()
  addEventListener(HARDWARE_BUILD_EVENT, finish)
  // Nothing is shown bare: the console waits for the kit's sheet, but not for ever.
  const ready = sheet.sheet ? Promise.resolve() : Promise.race([new Promise<void>((done) => { for (const e of ['load', 'error']) sheet.addEventListener(e, () => done(), { once: true }) }), wait(4000)])
  void ready.then(() => { d.dataset.ready = '' })

  const face = bindFace($('.nm-field'))

  /** On a desk the console grows with the window from the size it was drawn at; on a phone it stands in what the keyboard leaves. */
  const fit = () => {
    const zoom = coarse() || innerWidth <= 640 ? 1 : Math.min(1.7, Math.max(0.85, Math.min(innerWidth / 1344, innerHeight / 756)))
    shell.style.zoom = String(Math.round(zoom * 1000) / 1000)
    const v = visualViewport, pinched = !v || v.scale > 1.01
    d.style.setProperty('--seen', pinched ? '100dvh' : `${Math.round(v.height)}px`)
    d.style.setProperty('--seen-top', pinched ? '0px' : `${Math.round(v.offsetTop)}px`)
  }
  addEventListener('resize', fit)
  for (const e of ['resize', 'scroll']) visualViewport?.addEventListener(e, fit)
  fit()

  // Opened by a pointer, it gives the focus back to no ring: the browser's return of focus to the key that opened it is not a keyboard's.
  let byPointer = false
  addEventListener('pointerdown', () => { byPointer = true }, true)
  addEventListener('keydown', () => { byPointer = false }, true)

  let view: View = 'list', leave: (() => void) | null = null, modal = false
  const api = {
    d, $, ready, face, byPointer: () => byPointer,
    get view() { return view },
    /** What Escape does in the view shown, in place of closing: the card's goes to the list, and where the line has dropped it does nothing, for there is no game to go back to. */
    escape: null as (() => void) | null,
    onclose: null as (() => void) | null,
    show(v: View, title = '') {
      view = v
      if (v !== 'card') api.escape = v === 'out' ? () => {} : null
      d.dataset.view = v
      for (const s of d.querySelectorAll<HTMLElement>('section[data-view]')) s.hidden = s.dataset.view !== v
      $('.refresh').hidden = v !== 'list'
      $('#lobbies-h').textContent = title
    },
    open(input: Seam['input'] | null) {
      if (d.open) return
      leave = input?.push({ name: 'lobbies', solid: true, text: true }) ?? null
      const html = document.documentElement
      if (html.dataset.vxModalOpen !== '1') { html.dataset.vxModalOpen = '1'; modal = true }
      d.showModal()
    },
    /** The focus, once there is something to see it on. */
    focus(el: () => HTMLElement | null) { void ready.then(() => requestAnimationFrame(() => { if (d.open) el()?.focus({ preventScroll: true }) })) },
  }
  d.addEventListener('cancel', (e) => { if (api.escape) { e.preventDefault(); api.escape() } })
  d.addEventListener('close', () => {
    // (A browser lets a page keep a dialog from closing once, not each time it is asked.)
    if (view === 'out') { d.showModal(); return }
    leave?.(); leave = null
    if (modal) { delete document.documentElement.dataset.vxModalOpen; modal = false }
    if (byPointer) setTimeout(() => { const a = document.activeElement; if (a instanceof HTMLElement && a !== document.body && !d.contains(a)) a.blur() })
    api.onclose?.()
  })
  d.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && api.escape && !e.isComposing) { e.preventDefault(); api.escape(); return }
    const typing = e.target instanceof HTMLInputElement && e.target.type !== 'radio'
    if (typing || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
    const press = e.code === 'KeyR' && view === 'list' ? '.refresh' : e.code === 'KeyC' && view === 'here' ? '.k-link' : null
    if (press) { e.preventDefault(); $<HTMLButtonElement>(press)?.click() }
  })
  $('.k-close').addEventListener('click', () => d.close())
  return api
}
type Panel = ReturnType<typeof build>

/** Back to one's own world: the page again, with no server in its ticket or its address. */
function home() {
  dropTicket()
  const to = awayFrom(location.href)
  if (to === location.href) location.reload(); else location.replace(to)
}
/** The page again, into `server`. False where this window keeps nothing and the server has no phrase to put in an address. */
function into(master: string, t: Parameters<typeof leaveTicket>[1]): boolean {
  const to = new URL(awayFrom(location.href))
  if (!leaveTicket(master, t)) { if (!isPhrase(t.lobby)) return false; to.searchParams.set('join', t.lobby) }
  if (to.href === location.href) location.reload(); else location.replace(to)
  return true
}

// ── The list ──────────────────────────────────────────────────────────────

function list(p: Panel, s: () => Seam) {
  const { $ } = p
  const box = $('.rows'), say = $('.list-line'), phrase = $<HTMLInputElement>('#lobbies-phrase')
  const refresh = $<HTMLButtonElement>('.refresh'), join = $<HTMLButtonElement>('.k-join'), go = $<HTMLButtonElement>('.by-code'), host = $('.k-host')
  const bar = bindApertureScrollbar({ scroller: box, track: $<HTMLElement>('.rail'), thumb: $<HTMLElement>('.rail > i'), zoom: () => (box.getBoundingClientRect().height / box.clientHeight) || 1 })
  new ResizeObserver(() => bar.sync()).observe(box)
  const far_ = new Map<string, number | null>(), collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  let rows: Row[] = [], here = '', picked: string | null = null, touched = false, heard = false, failed = false, joining = false
  let asking: AbortController | null = null, going: AbortController | null = null, timer: ReturnType<typeof setInterval> | undefined, notBefore = 0

  const behind = (r: Row) => r.pin !== here
  const joinable = (r: Row) => !behind(r) && !fullOf(r)
  const order = (a: Row, b: Row) => Number(joinable(b)) - Number(joinable(a)) || Number(behind(a)) - Number(behind(b)) || b.players - a.players
    || (far_.get(a.id) ?? Infinity) - (far_.get(b.id) ?? Infinity) || collator.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)
  const span = (cls: string, text: string) => { const el = document.createElement('span'); el.className = cls; el.textContent = text; return el }
  const draw = () => {
    rows.sort((a, b) => order(a, b) || 0)
    if (!rows.some((r) => r.id === picked && joinable(r))) picked = rows.find(joinable)?.id ?? null
    const focused = box.contains(document.activeElement)
    const made = rows.map((r) => {
      const label = document.createElement('label'), radio = document.createElement('input'), led = document.createElement('i'), who = document.createElement('span'), nm = document.createElement('span'), name = document.createElement('b')
      label.dataset.id = r.id
      radio.type = 'radio'; radio.name = 'lobbies-row'; radio.value = r.id; radio.checked = r.id === picked; radio.disabled = !joinable(r)
      if (!joinable(r)) label.dataset.off = ''
      led.className = 'vx-craft-led'
      who.className = 'who'; nm.className = 'nm'
      name.textContent = r.name
      nm.append(name)
      if (r.locked && !behind(r)) nm.insertAdjacentHTML('beforeend', LOCK)
      who.append(nm, span('ab', behind(r) ? 'Updating' : r.about))
      const strip = span('strip vx-craft-display', '')
      if (!behind(r)) {
        const ac = span('ac', fullOf(r) ? 'Full' : r.locked ? 'Password' : 'Open')
        if (fullOf(r)) ac.dataset.full = ''; else if (r.locked) ac.insertAdjacentHTML('afterbegin', LOCK)
        strip.append(ac, span('of', count(r)), span('ms', far(r.ping ? far_.get(r.id) : null)))
      }
      radio.setAttribute('aria-label', behind(r) ? `${r.name}, updating` : `${r.name}, ${count(r)} players, ${fullOf(r) ? 'full' : r.locked ? 'password' : 'open'}`)
      label.append(radio, led, who, strip)
      return label
    })
    if (made.length) box.replaceChildren(...made)
    else { const e = document.createElement('p'); e.className = 'empty'; e.textContent = failed ? 'Could not reach the server list' : heard ? 'No servers up right now' : ''; box.replaceChildren(e) }
    if (focused) (box.querySelector<HTMLElement>('input:checked') ?? refresh).focus({ preventScroll: true })
    bar.sync(); keys()
  }
  const keys = () => {
    join.disabled = joining || !picked
    go.disabled = joining
    legend(join, joining ? 'Joining…' : 'Join')
  }
  /** How far each is: a few at once, filled in as they come, and the rows put in order again once if nobody has touched them. */
  const measure = async (again: boolean) => {
    const signal = asking?.signal
    await Promise.all(rows.filter((r) => r.ping && !behind(r) && (again || !far_.has(r.id))).slice(0, 60).map((r) => new Promise<void>((heard_) => {
      // (The rows wait for one answer of each, and not for the better ones after it.)
      void nearest(r.ping, (ms) => {
        far_.set(r.id, ms)
        const at = box.querySelector(`label[data-id="${r.id}"] .ms`)
        if (at) at.textContent = far(ms)
        heard_()
      }, signal).then(heard_)
    })))
    if (!touched && !signal?.aborted && p.view === 'list') { picked = null; draw() }
  }
  const load = async (byHand: boolean) => {
    if (Date.now() < notBefore) { if (byHand) line(say, `Could not reach the server list. Wait ${Math.ceil((notBefore - Date.now()) / 1000)} s.`, true); return }
    asking?.abort()
    const a = (asking = new AbortController())
    refresh.setAttribute('aria-busy', 'true')
    const [got, pin] = await Promise.all([listed(s().master, a.signal), release()])
    if (a.signal.aborted) return
    here = pin
    refresh.removeAttribute('aria-busy')
    failed = refused(got)
    if (refused(got)) {
      if (got.why === 'slow') notBefore = Date.now() + got.wait * 1000
      if (rows.length) line(say, 'Could not reach the server list', true)
    } else {
      rows = got.rows; heard = true
      // Only where the master takes a player's own server: the command would end at a closed door.
      host.hidden = !got.hosting
      if (byHand || say.textContent === 'Could not reach the server list') line(say, '')
    }
    draw()
    // The keys go to the row that is picked, unless somebody has already put them elsewhere.
    if (!byHand && !touched && p.view === 'list' && [p.d, refresh, document.body].includes(document.activeElement as HTMLElement)) p.focus(focus)
    if (!failed) void measure(byHand)
  }
  /** Joins: asks the master for the server (gone, another release, full), then loads the page again with it in the ticket. One at a time, and given up once the list is hidden. */
  const joinTo = async (server: string, name: string) => {
    if (joining) return
    const a = (going = new AbortController())
    joining = true; keys(); line(say, '')
    const [r, pin] = await Promise.all([lookup(s().master, server, a.signal), release()])
    if (a.signal.aborted || p.view !== 'list') return
    const why = refused(r) ? (r.why === 'gone' && !name ? 'Could not connect. Check the link or try again.' : `Could not connect to ${name || 'that server'}. Try again.`)
      : r.pin !== pin ? 'This server is updating. Try again in a few minutes.' : fullOf(r) ? 'This server is full.' : null
    if (!why && !refused(r) && into(s().master, { lobby: r.phrase ?? server, name: keptName(), label: r.name, requestedSeat: seatRole(s().requestedSeat) ?? 'player' })) return
    joining = false; keys()
    line(say, why ?? 'This window keeps nothing. Open the page in an ordinary one.', true)
    if (!name) { phrase.setAttribute('aria-invalid', 'true'); phrase.select() }
  }
  const focus = () => box.querySelector<HTMLElement>('input:checked') ?? refresh
  const joinPicked = () => { const r = rows.find((x) => x.id === picked); if (r) void joinTo(r.phrase ?? r.id, r.name) }
  box.addEventListener('change', (e) => { picked = (e.target as HTMLInputElement).value; touched = true; line(say, ''); keys() })
  box.addEventListener('dblclick', (e) => { const id = (e.target as Element).closest<HTMLElement>('label')?.dataset.id; if (id && id === picked) joinPicked() })
  box.addEventListener('scroll', () => { if (box.scrollTop > 0) touched = true }, { passive: true })
  $<HTMLFormElement>('.rows-form').addEventListener('submit', (e) => { e.preventDefault(); joinPicked() })
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); joinPicked() } })
  join.addEventListener('click', joinPicked)
  refresh.addEventListener('click', () => void load(true))
  phrase.addEventListener('input', () => { phrase.removeAttribute('aria-invalid'); line(say, '') })
  $<HTMLFormElement>('.find').addEventListener('submit', (e) => {
    e.preventDefault()
    const server = joinOf(phrase.value, location.href)
    if (server) return void joinTo(server, '')
    if (phrase.value.trim()) { phrase.setAttribute('aria-invalid', 'true'); line(say, 'Could not connect. Check the link or try again.', true) }
    phrase.focus()
  })
  return {
    /** Shown: asked at once, and quietly again while it is open and seen. */
    shown() {
      touched = joining = false
      line(say, '')
      draw()
      void load(false)
      clearInterval(timer)
      timer = setInterval(() => { if (p.d.open && p.view === 'list' && document.visibilityState === 'visible') void load(false) }, QUIET)
    },
    hidden() { clearInterval(timer); asking?.abort(); going?.abort(); joining = false; refresh.removeAttribute('aria-busy') },
    focus,
  }
}

// ── The card: joining, as the page starts ─────────────────────────────────

/** Why a join did not happen, where there is no going on. */
const said = (e: Refused): string => {
  switch (e.why) {
    case 'banned': return 'You are banned from this server.'
    case 'tries': return `Too many wrong passwords. Try again${e.wait ? ` in ${e.wait} s` : ' later'}.`
    case 'busy': case 'slow': return 'This server is busy. Try again in a moment.'
    default: return 'Could not connect. Check the link or try again.'
  }
}

/**
 * Joins `server` (a phrase, id or code) as the page starts, before the world is built: straight in where this browser
 * has a name and nothing else is asked, else by a card. Resolves with the door, or null, the list then open over a page
 * that goes on alone. A server that is updating, full or not found is looked for again by itself for a while. Given
 * up (Escape, Servers), nothing of it touches the page again.
 */
export async function arrive(o: { master: string; lobby: string; name: string | null; label: string; again?: boolean } & Pick<Seam, 'hud' | 'input'>): Promise<Door | null> {
  panel ??= build()
  const p = panel, { $ } = p
  seam = { master: o.master, hud: o.hud, input: o.input, door: null }
  const nameIn = $<HTMLInputElement>('#lobbies-name'), pwIn = $<HTMLInputElement>('#lobbies-pw'), pw = $('.pw'), pwLine = $('.pw-line'), cardLine = $('.card-line'), fields = $('.fields')
  const goKey = $<HTMLButtonElement>('.k-go'), listKey = $<HTMLButtonElement>('.k-list'), form = $<HTMLFormElement>('.card-form')
  // Everything waited for below is waited for through `on`: once `stop` is called, nothing after it is done.
  const stop = new AbortController(), on = unless(stop.signal)
  let row: Row | null = null, ms: number | null | undefined, measured = false, name = plain(o.name || keptName(), 24), press: (() => void) | null = null

  /** How far it is, asked once and filled in. */
  const measure = (r: Row) => { if (r.ping && !measured) { measured = true; void nearest(r.ping, (v) => { ms = v; if (p.view === 'card' && row?.pin === pin) $('.readout .ms').textContent = far(v) }, stop.signal) } }
  /** The card as it stands. `ask`: its fields are open to type in. `main`: what its main key says, or nothing where it has none to press. */
  const card = (v: { ask?: boolean; locked?: boolean; main?: string | null; line?: string; quiet?: boolean; wrong?: string }) => {
    $('.to').textContent = row?.name || plain(o.label, 48) || (isPhrase(o.lobby) ? o.lobby : 'Server')
    const about = $('.about'), updating = !!row && row.pin !== pin
    about.textContent = row?.about ?? ''; about.hidden = !row?.about
    $('.readout .of').textContent = updating ? 'Updating' : row ? `${count(row)} players` : ''
    $('.readout .ms').textContent = updating ? '' : far(row && !row.ping ? null : ms)
    fields.hidden = !v.ask && v.main !== 'Joining…'
    // (A server that was not found has nothing to show on the glass; one still being asked for will.)
    $('.readout').hidden = !row && fields.hidden
    pw.hidden = !v.locked
    for (const f of [nameIn, pwIn]) f.disabled = !v.ask
    p.face.enable(!!v.ask)
    line(pwLine, v.wrong ?? '', true)
    if (v.wrong) pwIn.setAttribute('aria-invalid', 'true'); else pwIn.removeAttribute('aria-invalid')
    line(cardLine, v.line ?? '', !v.quiet)
    goKey.hidden = v.main === null
    goKey.disabled = v.main === 'Joining…'
    legend(goKey, v.main ?? 'Join')
    if (p.view !== 'card' || !p.d.open) { p.show('card'); p.open(o.input) }
  }
  let pin = '', locked = false
  const pressed = () => new Promise<void>((done) => { press = done })
  /** Fields to fill in: resolves once they are, with the name kept. */
  const askFor = async (wrong = '', soon = 0) => {
    if (!nameIn.value) nameIn.value = name
    card({ ask: true, locked, wrong })
    if (soon) { goKey.disabled = true; setTimeout(() => { if (press) goKey.disabled = false }, soon * 1000) }
    const empty = () => (!plain(nameIn.value, 24) ? nameIn : locked && !pwIn.value ? pwIn : null)
    p.focus(() => { const at = wrong ? pwIn : document.activeElement === nameIn || document.activeElement === pwIn ? null : empty() ?? nameIn; if (wrong) pwIn.select(); return at })
    for (;;) {
      await on(pressed())
      const at = empty()
      if (!at) break
      at.focus()
    }
    name = plain(nameIn.value, 24)
    card({ main: 'Joining…', locked })
  }
  form.onsubmit = (e) => { e.preventDefault(); const f = press; press = null; f?.() }
  pwIn.oninput = () => { pwIn.removeAttribute('aria-invalid'); line(pwLine, '') }
  p.escape = () => stop.abort()
  listKey.onclick = () => stop.abort()

  // A name to ask for is asked at once: the card need not wait for the master to be read.
  const first = lookup(o.master, o.lobby, stop.signal)
  let wants = !name, until = Date.now() + LOOK_FOR, typed = false
  const slow = setTimeout(() => { if (!p.d.open && !stop.signal.aborted) card(o.again ? { main: null, line: 'Reconnecting…', quiet: true } : { main: 'Joining…', locked }) }, UNSEEN)

  const forever = new Promise<never>(() => {})
  const run = async (): Promise<Door> => {
    let asked_: Promise<void> | null = null
    if (wants) { row = await on(Promise.race([first.then((r) => (refused(r) ? null : r)), wait(250).then(() => null)])); pin = row?.pin ?? ''; locked = !!row?.locked; asked_ = askFor(); asked_.catch(() => { /* given up */ }); typed = true }
    pin = await on(release())
    for (let got: Row | No = await on(first); ; got = await on(lookup(o.master, o.lobby, stop.signal))) {
      /** Says why not, and waits for the key, or for a while. */
      const hold = async (text: string, wait_: number) => {
        clearTimeout(slow)
        const looking = Date.now() < until
        card(o.again && looking ? { main: null, line: 'Reconnecting…', quiet: true } : { main: o.again ? 'Reconnect' : 'Try again', line: o.again ? 'Connection lost' : text, quiet: !!row && !o.again && text.startsWith('This server is') })
        p.focus(() => goKey.hidden ? listKey : goKey)
        const key_ = pressed().then(() => { until = Date.now() + LOOK_FOR })
        await on(looking ? Promise.race([key_, wait(wait_)]) : key_)
        press = null
      }
      if (refused(got)) { await hold('Could not connect. Check the link or try again.', Math.max(LOOK_EVERY, got.wait * 1000)); asked_ = null; continue }
      row = got
      if (row.pin !== pin) { if (await on(renewed(row.pin))) { if (!into(o.master, { ...o, name })) location.reload(); await on(forever) } await hold('This server is updating. Try again in a few minutes.', LOOK_EVERY); asked_ = null; continue }
      measure(row)
      if (fullOf(row)) { await hold('This server is full.', LOOK_EVERY); asked_ = null; continue }
      const as = row.phrase ?? o.lobby
      locked = row.locked && (typed || !name || !knows(as))
      if (asked_) { // Its fields are open already: only what the master said is new.
        $('.to').textContent = row.name; $('.about').textContent = row.about; $('.about').hidden = !row.about
        $('.readout .of').textContent = `${count(row)} players`
        const late = pw.hidden && locked
        pw.hidden = !locked
        await on(asked_)
        asked_ = null
        if (late && !pwIn.value) await askFor()
      } else if (!name || (locked && !pwIn.value)) { typed = true; await askFor() }
      else if (p.d.open) card({ main: 'Joining…', locked })
      try {
        let once = true
        return await enter({
          master: o.master, lobby: o.lobby, get name() { return name }, signal: stop.signal,
          password: async ({ why, wait: soon }) => {
            // A server takes a breath of a few seconds after a wrong one (door.mjs): waited out here, not by the player.
            if (why === 'tries' && soon <= 8 && pwIn.value) { await on(wait(soon * 1000 + 100)); return pwIn.value }
            // The password typed on the card, the first time it is asked for; after that, the card again.
            if (!(why === 'password' && once && pwIn.value)) {
              clearTimeout(slow)
              forget(as)
              locked = typed = true
              await askFor(why === 'wrong' ? 'Wrong password. Try again.' : why === 'tries' ? said(new Refused('', 'tries', soon)) : '', why === 'tries' ? soon : 0)
            }
            once = false
            return pwIn.value
          },
        })
      } catch (e) {
        stop.signal.throwIfAborted()
        const r = e instanceof Refused ? e : new Refused(String(e), 'other')
        // (`older` and `newer` are the door's words for a page and a server that speak different protocols.)
        const why: string = r.why, updating = why === 'pin' || why === 'newer'
        if (why === 'older') {
          clearTimeout(slow)
          card({ main: 'Reload', line: 'This page is older than the server.', quiet: true })
          p.focus(() => goKey)
          await on(pressed())
          if (!into(o.master, { ...o, name })) location.reload()
          await on(forever)
        }
        if (r.why === 'banned') { card({ main: null, line: said(r) }); await on(forever) }
        // (No line to the host will not mend by itself: another try is the player's to ask for, unless it is coming back.)
        if (!o.again && !updating && !['full', 'gone', 'busy'].includes(why)) until = 0
        await hold(r.why === 'full' ? 'This server is full.' : updating ? 'This server is updating. Try again in a few minutes.' : said(r), Math.max(LOOK_EVERY, r.wait * 1000))
      }
    }
  }
  const door = await run().catch((e) => { if (stop.signal.aborted) return null; throw e })
  clearTimeout(slow)
  p.escape = null; form.onsubmit = null; listKey.onclick = null
  pwIn.value = ''
  if (!door) {
    // Given up: the page goes on now.
    notice(null)
    dropTicket()
    history.replaceState(history.state, '', awayFrom(location.href))
    openList()
    return null
  }
  const at = row as Row | null
  joinedAs = { server: door.server.phrase ?? at?.phrase ?? o.lobby, name }
  remember(joinedAs.server); keepName(name)
  p.d.close()
  door.ongone = (why, back) => { early.gone = [why, back] }
  door.ontold = (text) => { if (early.told.length < 50) early.told.push(text) }
  return door
}

// ── The console's ways in ─────────────────────────────────────────────────

let listing: ReturnType<typeof list> | null = null
let room: ReturnType<typeof inLobby> | null = null

function openList() {
  if (!seam) return
  const p = (panel ??= build())
  if (!listing) {
    listing = list(p, () => seam!)
    p.$('.k-host').addEventListener('click', () => void openHost(p))
    p.$('.k-back').addEventListener('click', openList)
  }
  p.show('list', 'Servers')
  p.onclose = () => listing?.hidden()
  p.open(seam.input)
  listing.shown()
  p.focus(() => listing!.focus())
}
async function openHost(p: Panel) {
  const { hostCommand } = await import('./lobbies-admin.ts')
  const cmd = p.$('.cmd'), copy = p.$<HTMLButtonElement>('.k-copy')
  cmd.textContent = hostCommand(masterOf(seam?.master ?? '') ?? 'https://<a master>')
  listing?.hidden()
  p.show('host', 'Host a server')
  copy.onclick = () => void copied(copy, cmd.textContent ?? '', cmd)
  p.focus(() => copy)
}
/** Copies `text`, says so on the key for a moment, or selects it where the browser will not copy. */
async function copied(el: HTMLElement, text: string, shown: Element) {
  try { await navigator.clipboard.writeText(text) } catch { getSelection()?.selectAllChildren(shown); return }
  const was = el.dataset.words ??= el.querySelector('.vx-craft-legend')?.textContent ?? ''
  legend(el, 'Copied')
  setTimeout(() => legend(el, was), 1500)
}

/** Opens the console from the realm's keys: the server this page is in, or the list. */
export function open(s: Seam) {
  seam = { ...s, door: s.door ?? seam?.door ?? null }
  if (seam.door) { inside(seam as Seam & { door: Door }); room!.open() } else openList()
}

// ── In a server ───────────────────────────────────────────────────────────

/** In a server: its tag in the corner, its notices, who is here, and the way to bring friends. */
export function inside(s: Seam & { door: Door }) {
  seam = s
  panel ??= build()
  room ??= inLobby(panel, s)
}

function inLobby(p: Panel, s: Seam & { door: Door }) {
  const { $ } = p, door = s.door
  const srv = { ...door.server, name: plain(door.server.name, 48) || 'A server', about: plain(door.server.about, 200) }
  const code = !srv.phrase && isCode(joinedAs?.server) ? joinedAs!.server : null
  // The tag: whose server this is, always, and a way to its console.
  const tag = document.createElement('button')
  tag.id = 'lobby-tag'; tag.type = 'button'; tag.className = 'vx-button'
  tag.setAttribute('aria-haspopup', 'dialog'); tag.setAttribute('aria-keyshortcuts', 'F7')
  const span = (cls: string, text = '') => { const el = document.createElement('span'); el.className = cls; el.textContent = text; el.setAttribute('aria-hidden', 'true'); return el }
  const lamp = span('lamp'), nm = span('nm', srv.name), n = span('q n'), label = document.createElement('span')
  label.style.cssText = 'display:inline-flex;align-items:center;gap:8px;min-inline-size:0;max-inline-size:100%;overflow:hidden'
  label.append(lamp, nm, n, span('q way', 'F7'))
  tag.append(label)
  document.body.append(tag)
  addEventListener('pointerup', () => setTimeout(() => { if (document.activeElement === tag) tag.blur() }))

  const people = $('.people'), told = $('.told')
  let names: { name: string; me: boolean; colour?: string }[] = [], silent = false, out: { line: string; bad: boolean; again: boolean; main: string | null } | null = null, admin = false
  const tell = (text: string) => { told.textContent = plain(text, 200) }
  const draw = () => {
    n.textContent = out ? '' : names.length ? `${names.length} of ${srv.most}` : ''
    lamp.classList.toggle('off', !!out)
    tag.setAttribute('aria-label', out ? `${srv.name}: ${out.line}` : `${srv.name}${names.length ? `, ${names.length} of ${srv.most} players` : ''}. Invite friends`)
    const row = (text: string, me: boolean, colour?: string) => { const li = document.createElement('li'), t = document.createElement('span'); t.textContent = text; if (colour) { const dot = document.createElement('span'); dot.style.cssText = `flex:none;inline-size:10px;block-size:10px;border-radius:50%;margin-inline-end:10px;background:${colour}`; dot.setAttribute('aria-hidden', 'true'); li.append(dot) } li.append(t); if (me) { const i = document.createElement('i'); i.textContent = '(you)'; li.append(i) } return li }
    people.replaceChildren(...(names.length ? names.map((w) => row(w.name, w.me, w.colour)) : silent ? [row('Player list unavailable', false)] : []))
    $('.roster .count').textContent = names.length ? `${names.length} of ${srv.most}` : ''
    $('.is-full').textContent = names.length && names.length >= srv.most ? `Server is full (${names.length} of ${srv.most})` : ''
    $('.is-full').hidden = !$('.is-full').textContent
  }
  const refresh = async () => {
    if (out) return
    const now = (await door.people()).map((w) => ({ name: plain(w.name, 30) || 'Someone', me: w.me, colour: w.colour }))
    silent = !now.length
    if (now.length) names = now
    draw()
  }
  void refresh()
  const every = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, PEOPLE_EVERY)
  draw()

  // ── Bringing friends ──
  const give = $('.give'), well = $<HTMLButtonElement>('.phrase')
  const url = srv.phrase ? linkTo(srv.phrase, location.href) : code
  $('.invite').hidden = !url
  $('.phrase b').textContent = srv.phrase ?? code ?? ''
  well.style.setProperty('--letters', String((srv.phrase ?? code ?? '').length))
  $('.phrase .link').textContent = srv.phrase ? linkText(srv.phrase, location.href) : ''
  if (url) {
    const words = srv.phrase ? 'Copy link' : 'Copy code', shares = !!srv.phrase && typeof navigator.share === 'function', first = shares && coarse()
    const copy = key(words, 'k-link', { corner: 'C', main: !first }), share = key(first ? 'Share link' : 'Share', 'k-share', { main: first })
    give.innerHTML = shares ? (first ? share + copy : copy + share) : copy
    const link = $('.k-link')
    for (const el of [link, well]) el.addEventListener('click', () => void copied(link, url, $('.phrase b')))
    give.querySelector('.k-share')?.addEventListener('click', () => void shareGame({ title: srv.name, url }).then((how) => { if (how === 'fallback') void copied(link, url, $('.phrase b')) }))
  }

  // ── What the server says, and its end ──
  door.ontold = (text) => { tell(text); if (!p.d.open || p.view !== 'here') s.hud.notice(`The server says: ${plain(text, 200)}`, 6000) }
  // The address's way in (a preview's `?lobby=`, boot.ts) says it in the door's banner as well; `arrive` keeps it in `early` until now.
  const was = door.ongone
  door.ongone = (why, back) => {
    if (!early.gone && was) was(why, back)
    early.gone = null
    clearInterval(every)
    const server = srv.phrase ?? joinedAs?.server
    if (back && server) return void comeBack(server)
    ended(/kicked/.test(why) ? 'An admin kicked you out.' : /banned/.test(why) ? 'You are banned from this server.' : /another page/.test(why) ? 'You joined from another tab.' : back ? 'Connection lost' : plain(why.replace(/^The server sent this page away: /, ''), 200))
  }
  const ended = (text: string) => { out = { line: text, bad: true, again: false, main: null }; showOut() }
  /** The console shut, or another view in its place: no password stays in a field. */
  const unsaid = () => { amIn.value = ''; built?.hidden() }
  const showOut = () => {
    draw()
    unsaid()
    $('.out-to').textContent = srv.name
    line($('.out-line'), out!.line, out!.bad)
    $('.k-again').hidden = !out!.main
    p.show('out')
    p.onclose = null
    p.open(s.input)
    p.focus(() => $<HTMLElement>(out!.main ? '.k-again' : '.k-home'))
  }
  let looking = false
  /** Goes back in by itself: the server is looked for until it is there again, and the page loaded into it. For a while, and not round and round. */
  const comeBack = async (server: string, asked_ = false) => {
    if (looking) return
    looking = true
    notice(null)
    out = { line: 'Reconnecting…', bad: false, again: true, main: null }
    showOut()
    const here = await release(), never = new AbortController().signal
    const rounds = asked_ || back()
    for (let tries = 0; rounds && tries < LOOK_FOR / LOOK_EVERY; tries++) {
      // (Asleep in a pocket it asks nothing, and nothing is counted: it goes on when it is looked at.)
      await wait(tries ? LOOK_EVERY : 1000)
      while (document.visibilityState !== 'visible') await new Promise((done) => document.addEventListener('visibilitychange', done, { once: true }))
      const r = await lookup(s.master, server, never)
      if (refused(r)) { if (r.wait) await wait(r.wait * 1000); continue }
      if (r.pin !== here && !(await renewed(r.pin))) { out.line = 'This server is updating. Try again in a few minutes.'; if (p.view === 'out') line($('.out-line'), out.line); continue }
      if (into(s.master, { lobby: server, name: joinedAs?.name ?? door.name, label: srv.name, again: true })) return
      break
    }
    looking = false
    out = { line: 'Connection lost', bad: true, again: false, main: 'Reconnect' }
    showOut()
  }
  $('.k-again').addEventListener('click', () => { const server = srv.phrase ?? joinedAs?.server; if (server) void comeBack(server, true) })
  $('.k-home').addEventListener('click', home)
  $('.k-leave').addEventListener('click', home)

  // ── Becoming an admin, and the admin's controls (built once the server has said yes) ──
  const am = $('.am'), amIn = $<HTMLInputElement>('#lobbies-admin'), amDone = $('.am-done'), amKey = $('.k-admin')
  let built: { shown(): void; hidden(): void } | null = null
  const controls = async () => {
    if (!built) {
      const { adminControls } = await import('./lobbies-admin.ts')
      built = adminControls($('section[data-view="admin"]'), door, srv, () => { nm.textContent = srv.name; $('#lobbies-h').textContent = srv.name; draw() })
    }
    p.show('admin', srv.name)
    built.shown()
  }
  const becoming = async () => {
    const password = amIn.value
    amIn.value = ''
    if (!password) { amIn.focus(); return }
    const a = await door.lobby.admin(password)
    if (a.ok !== true) { line(amDone, a.why === 'wrong password' ? 'Wrong password. Try again.' : plain(a.why, 160), true); amIn.focus(); return }
    admin = true
    line(amDone, '')
    await controls()
  }
  amKey.hidden = !srv.admins
  amKey.addEventListener('click', () => { if (admin) return void controls(); am.hidden = !am.hidden; line(amDone, ''); if (!am.hidden) amIn.focus() })
  $('.am-go').addEventListener('click', () => void becoming())
  amIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void becoming() } })

  const show = () => {
    if (out) return showOut()
    p.show('here', srv.name)
    am.hidden = true
    p.onclose = unsaid
    p.open(s.input)
    void refresh()
    p.focus(() => $<HTMLElement>(url && !coarse() ? '.k-link' : '.k-close'))
  }
  tag.addEventListener('click', show)
  s.input.always('F7', (e) => { if (e.repeat || p.d.open) return; e.preventDefault(); show(); return true })
  // Said before this room was up: told now.
  for (const t of early.told.splice(0)) door.ontold(t)
  if (early.gone) door.ongone(...early.gone)
  return { open: show }
}

/** Whether to go back in by itself again: not a fourth time in three minutes, when it is plainly not staying. */
function back(): boolean {
  try {
    const at: number[] = (JSON.parse(sessionStorage.getItem('village.back') ?? '[]') as number[]).filter((t) => Date.now() - t < 180_000)
    if (at.length >= 3) return false
    sessionStorage.setItem('village.back', JSON.stringify([...at, Date.now()]))
  } catch { /* nothing kept, nothing counted */ }
  return true
}

/** Bind one reliable, ordered data channel on the host. The host assigns the role when accepting the peer. */
export function bindLobbySeat(channel: RTCDataChannel, role: SeatRole, handlers: {
  player(packet: unknown): void
  director(command: DirectorCommand): void
}): () => void {
  if (!seatRole(role)) throw new Error('Unknown lobby seat role')
  const receive = (event: MessageEvent<unknown>) => {
    if (typeof event.data !== 'string' || event.data.length > 4096) return
    let packet: unknown
    try { packet = JSON.parse(event.data) } catch { return }
    if (role === 'player') { handlers.player(packet); return }
    const command = readDirectorCommand(packet)
    if (command) handlers.director(command)
  }
  channel.addEventListener('message', receive)
  return () => channel.removeEventListener('message', receive)
}
