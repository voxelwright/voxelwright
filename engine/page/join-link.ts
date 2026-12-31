// What someone types, pastes or opens to reach a server (#2386): its phrase (`foggy-pelican-trolley`), a link to this
// site that ends in one, or the 20-letter code of a server with no phrase. Also what this browser keeps about joining:
// the ticket a join leaves for the page as it loads again, and which servers have let this player in.
// Pure but for the two stores, and read by the page's start: nothing here draws, and nothing here fetches.
import type { SeatRole } from './connect.ts'
import { save } from './save.ts'

/** Three words of 2 to 11 letters (services/master/src/phrase.rs `shape`). */
const PHRASE = /^[a-z]{2,11}(?:-[a-z]{2,11}){2}$/, CODE = /^[0-9a-z]{20}$/
export const isPhrase = (v: unknown): v is string => typeof v === 'string' && PHRASE.test(v)
export const isCode = (v: unknown): v is string => typeof v === 'string' && CODE.test(v)

/** The words of a phrase as people write them: capitals, spaces, dots or underscores for the dashes. */
const words = (v: string) => v.trim().toLowerCase().replace(/[\s._-]+/g, '-').replace(/^-|-$/g, '')

/** The phrase or code in what was typed or pasted, or null. `site` is this page's address: a link to another site is not one. */
export function joinOf(typed: string, site: string): string | null {
  const text = typed.trim()
  if (!text || text.length > 300) return null
  if (/[/?:]/.test(text)) {
    const here = URL.parse(site), to = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text.replace(/^\/+/, '')}`)
    const bare = (host: string) => host.replace(/^www\./, '')
    if (!here || !to || !/^https?:$/.test(to.protocol) || bare(to.host) !== bare(here.host)) return null
    let last = to.pathname.replace(/\/+$/, '').split('/').at(-1) ?? ''
    try { last = decodeURIComponent(last) } catch { return null }
    for (const v of [to.searchParams.get('join'), last]) if (v && isPhrase(words(v))) return words(v)
    const code = to.searchParams.get('lobby')?.toLowerCase()
    return isCode(code) ? code : null
  }
  const phrase = words(text)
  return isPhrase(phrase) ? phrase : isCode(text.toLowerCase()) ? text.toLowerCase() : null
}

/** The link that takes a friend to `phrase`, from the page at `site`. */
export const linkTo = (phrase: string, site: string): string => new URL(`/${phrase}`, site).href
/** The same as it is read: no scheme. */
export const linkText = (phrase: string, site: string): string => linkTo(phrase, site).replace(/^https?:\/\//, '')

/** This page's address with no server in it: where leaving one goes, or a reload would join it again. */
export function awayFrom(at: string): string {
  const u = new URL(at), last = u.pathname.split('/').at(-1) ?? ''
  let phrase = last
  try { phrase = decodeURIComponent(last) } catch { /* not one */ }
  if (isPhrase(words(phrase))) u.pathname = u.pathname.slice(0, -last.length)
  for (const key of ['lobby', 'name', 'join']) u.searchParams.delete(key)
  return u.href
}

// ── The ticket ──

/** Where the server a join chose waits while the page loads again (boot.ts takes it): this tab's, never the address, and never with a password. */
export const TICKET = 'village.join'
export interface Ticket { lobby: string; name: string | null; label: string; requestedSeat: SeatRole; /** Written by the page as it came back to a server it was in, not by a click. */ again: boolean }

/** Leaves the ticket. False where this window keeps nothing, and the page cannot be loaded into a server. */
export function leaveTicket(master: string, t: Partial<Ticket> & { lobby: string }): boolean {
  try {
    sessionStorage.setItem(TICKET, JSON.stringify({ master, lobby: t.lobby, name: t.name || null, label: t.label ?? '', requestedSeat: t.requestedSeat ?? 'player', again: t.again === true, at: Date.now() }))
    return true
  } catch { return false }
}
export const dropTicket = (): void => { try { sessionStorage.removeItem(TICKET) } catch { /* nothing kept */ } }
/** The ticket for this master, taken: read once and gone. Older than a minute, it is nobody's. */
export function takeTicket(master: string): Ticket | null {
  try {
    const kept = sessionStorage.getItem(TICKET)
    sessionStorage.removeItem(TICKET)
    const v = kept ? JSON.parse(kept) as Record<string, unknown> : null
    if (!v || v.master !== master || typeof v.lobby !== 'string' || !/^[0-9A-Za-z-]{1,40}$/.test(v.lobby) || !(Math.abs(Date.now() - Number(v.at)) < 60_000)) return null
    return { lobby: v.lobby, name: typeof v.name === 'string' ? v.name : null, label: String(v.label ?? ''), requestedSeat: v.requestedSeat === 'director-drone' ? 'director-drone' : 'player', again: v.again === true }
  } catch { return null }
}

// ── The player ──

const NAME = 'village.name', KNOWN = 'village.known'
/** The most servers remembered: the newest. */
const KNOWN_MOST = 50
/** The name a visitor goes by, kept in this browser (presence.ts reads the same), or nothing yet. */
export const keptName = (): string => { try { return (save.prefs.getItem(NAME) ?? '').trim() } catch { return '' } }
export const keepName = (name: string): void => { try { if (name) save.prefs.setItem(NAME, name); else save.prefs.removeItem(NAME) } catch { /* a window that keeps nothing */ } }

const known = (): string[] => { try { const v: unknown = JSON.parse(save.prefs.getItem(KNOWN) ?? '[]'); return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [] } catch { return [] } }
/** Whether that server has let this browser in: it will again, with no password asked (the server says otherwise if not). */
export const knows = (server: string): boolean => known().includes(server)
export const remember = (server: string): void => { try { save.prefs.setItem(KNOWN, JSON.stringify([server, ...known().filter((s) => s !== server)].slice(0, KNOWN_MOST))) } catch { /* asked again next time */ } }
export const forget = (server: string): void => { try { save.prefs.setItem(KNOWN, JSON.stringify(known().filter((s) => s !== server))) } catch { /* the same */ } }
