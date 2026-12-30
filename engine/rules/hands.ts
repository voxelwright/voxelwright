// What a realm puts in a person's hands (#264, the HANDS lane): for the world's process. A rule offers people
// things to do (`world.offer`), each a word to show and how it is done (tapped or held, aimed or not). Pages turn
// them into keys and buttons without knowing what any of them means, and when someone does one the rule that
// offered it hears `act`: who, which, and what their aim met. An aim meets people and actors as well as cells:
// figures are in no cell, so they are looked for here, where everyone's feet are known.
//
// Nothing here knows what an action is for. A punch, a purchase and a wave are an id and a word.
//
// And what a realm shows a person (`world.show`): a line, meters, a score, a choice to pick from, to one person or
// to all. They are a rule's own numbers and words, shown: an alarm, a health bar, a lap count, a round's clock are
// none of them words the engine has. Every word is cleaned and cut as a name is, and pages put it as text.

import { OWN } from '../page/keys.ts'
import type { Offer, Shown } from '../page/link.ts'
import type { Folk, Hear, Person, Post, RuleRef, Want, Wrong } from './records.ts'

/** What a look met first: a cell of the world, or someone's body. `far`: cells from the eye, or from whoever did it. */
export type Met =
  | { kind: 'cells'; at: number[]; far: number; material: number }
  | { kind: 'actor' | 'seat' | 'page'; id: string | undefined; name: string; mine: boolean; at: number[]; far: number; up: number }
/** What a rule hears of something done that it offered. */
interface Acted { by: string; name: string; action: string; phase: 'up' | 'down' | 'tap'; at: number[]; from: number[]; to: number[]; met?: Met | null; using?: { thing: string; name: string } }
/** What the world's process gives `hands`. */
export interface HandsOptions {
  folk: Folk
  tall: number
  look: (from: number[], to: number[]) => { at: number[] | null; kind: number; far: number }
  text: (written: unknown, most: number) => string
  tell: Post
  hear: Hear
  using?: (by: string) => { thing: string; name: string } | undefined
  clock?: () => number
}

const ID = /^[a-z0-9][a-z0-9-]{0,23}$/, KEY = /^Key[A-Z]$/
/** Keys that move the body or belong to the page whatever a realm offers (page/keys.ts). */
const KEPT = new Set(Object.keys(OWN))
/** The most a rule may offer, the most people one offer may be for, and the most a person may do a second. */
const OFFERS_MOST = 16, FOR_MOST = 64, ACTS_A_SECOND = 30
/** How far round its middle a body is met by an aim, cells. */
const GIRTH = 4
/** Arm's length, cells: someone this near and in front of the one who does a thing is who it is done at, whatever the eye's own line passes. */
const ARM = 26
/** The most a rule may show at once, the most meters and picks in one of them, and how long a line, a label and a pick's word may be. */
const SHOWS_MOST = 8, METERS_MOST = 4, PICKS_MOST = 6, LINE_MOST = 80, LABEL_MOST = 24
const COLOUR = /^#[0-9a-f]{6}$/

/**
 * @param folk    everyone with a body, by the name the world knows them by: {by, name, at (feet), rule?, short?, seat, down}
 * @param tall    how tall a body is, cells
 * @param look    the first cell along a line that is not air: (from, to) => {at, kind, far}
 * @param text    what cleans text someone wrote, to a length
 * @param tell    says something to the server (the offers as they stand, for pages)
 * @param hear    tells one rule something happened: (rule id, event, e)
 * @param using   what someone holds (rules/holding.ts): {thing, name}, or nothing
 * @param clock   the world's clock, ms, that `p.down` is written on (world.mjs `simNow`)
 */
export function hands({ folk, tall, look, text, tell, hear, using = () => undefined, clock = () => Date.now() }: HandsOptions) {
  /** By rule and id: what is offered. */
  const offers = new Map<string, Offer>()
  const acted = new Map<string, { since: number; n: number }>()
  const said = () => tell({ offers: [...offers.values()] })
  /** By rule and id: what is shown. */
  const shows = new Map<string, Shown>()
  const shown = () => tell({ shown: [...shows.values()] })
  /** Who something is for, as a rule says it: null for everyone, a list of ids, or undefined if it is not said rightly. */
  const forWhom = (to: unknown) => { if (to === null) return null; const who = (Array.isArray(to) ? to as unknown[] : [to]).filter((v): v is string => typeof v === 'string' && v.length <= 24).slice(0, FOR_MOST); return who.length ? who : undefined }
  /**
   * `world.show(id, {line, meters, score, choice, to})`: shows something, or changes it (only the fields given change;
   * a field given as null is taken away); `hide: true` takes all of it away.
   */
  const show = (rule: RuleRef, w: Want, _now: number, wrong: Wrong) => {
    const id = w.id
    if (typeof id !== 'string' || !ID.test(id)) return wrong('what is shown has an id of its rule\'s own: lower-case letters, digits and dashes, up to 24')
    const at = `${rule.id}/${id}`, old = shows.get(at)
    if (w.hide === true) { if (shows.delete(at)) shown(); return }
    if (!old) { let mine = 0; for (const o of shows.values()) if (o.rule === rule.id) mine++; if (mine >= SHOWS_MOST) return wrong(`a rule may show ${SHOWS_MOST} things at once`) }
    const next: Shown = { rule: rule.id, id, line: old?.line ?? '', meters: old?.meters ?? [], score: old?.score ?? null, choice: old?.choice ?? null, to: old?.to ?? null }
    if (w.line !== undefined) next.line = w.line === null ? '' : text(w.line, LINE_MOST)
    if (w.meters !== undefined) {
      // A meter is how full, of how much: {label, value, of (1 unless said), colour}.
      next.meters = []
      for (const m of Array.isArray(w.meters) ? w.meters.slice(0, METERS_MOST) as (Want | null)[] : []) {
        if (!m || typeof m !== 'object' || !Number.isFinite(m.value)) { wrong(`a meter of "${id}" is {label, value, of, colour}: value a number`); continue }
        // (`Number.isFinite` says what is a number.)
        const of = Number.isFinite(m.of) && (m.of as number) > 0 ? m.of as number : 1
        next.meters.push({ label: text(m.label, LABEL_MOST), full: Number(Math.max(0, Math.min(1, (m.value as number) / of)).toFixed(3)), colour: typeof m.colour === 'string' && COLOUR.test(m.colour.toLowerCase()) ? m.colour.toLowerCase() : '' })
      }
    }
    if (w.score !== undefined) {
      // A score is a number or a few characters, with a label: a count, a place, a clock.
      const v = w.score && typeof w.score === 'object' ? (w.score as Want).value : w.score
      next.score = w.score === null ? null : { label: text((w.score as Want | undefined)?.label, LABEL_MOST), value: Number.isFinite(v) ? String(Math.round((v as number) * 100) / 100) : text(v, 12) }
      if (next.score && !next.score.value) { next.score = null; wrong(`the score of "${id}" is a number, a few characters, or {label, value}`) }
    }
    if (w.choice !== undefined) {
      // A choice is words to pick from: the rule hears which was picked, and by whom.
      const picks: { id: string; word: string }[] = []
      for (const c of Array.isArray(w.choice) ? w.choice.slice(0, PICKS_MOST) as (string | Want | null)[] : []) {
        const pick = typeof c === 'string' ? { id: c, word: c } : c
        if (!pick || typeof pick.id !== 'string' || !ID.test(pick.id) || !text(pick.word, LABEL_MOST)) { wrong(`a pick of "${id}" is {id, word}: the id lower-case letters, digits and dashes`); continue }
        picks.push({ id: pick.id, word: text(pick.word, LABEL_MOST) })
      }
      next.choice = picks.length ? picks : null
    }
    if (w.to !== undefined) { const who = forWhom(w.to); if (who === undefined) wrong('who it is shown to is to: an id of world.people, a list of them, or null for everyone'); else next.to = who }
    if (!next.line && !next.meters.length && !next.score && !next.choice) { if (shows.delete(at)) shown(); return }
    shows.set(at, next)
    shown()
  }
  /** `world.offer(id, {word, hold, aim, key, to})`: offers something to do, changes it, or (word: null) takes it back. */
  const offer = (rule: RuleRef, w: Want, _now: number, wrong: Wrong) => {
    const id = w.id
    if (typeof id !== 'string' || !ID.test(id)) return wrong('what is offered has an id of its rule\'s own: lower-case letters, digits and dashes, up to 24')
    const at = `${rule.id}/${id}`
    if (w.word === null) { if (offers.delete(at)) said(); return }
    const old = offers.get(at), word = w.word === undefined ? old?.word : text(w.word, 24)
    if (!word) return wrong(`offer "${id}" needs a word to show: word, up to 24 characters`)
    if (!old) { let mine = 0; for (const o of offers.values()) if (o.rule === rule.id) mine++; if (mine >= OFFERS_MOST) return wrong(`a rule may offer ${OFFERS_MOST} things to do`) }
    const next: Offer = { rule: rule.id, id, word, hold: old?.hold ?? false, aim: old?.aim ?? false, key: old?.key ?? '', to: old?.to ?? null }
    if (w.hold !== undefined) next.hold = w.hold === true
    if (w.aim !== undefined) next.aim = w.aim === true
    if (w.key !== undefined) { if (typeof w.key === 'string' && KEY.test(w.key) && !KEPT.has(w.key)) next.key = w.key; else { next.key = ''; if (w.key) wrong(`a key is "KeyE" to "KeyZ" and not one the page keeps (${[...KEPT].map((k) => k.slice(3)).join(', ')}): the page picks one`) } }
    // Who it is for: one person, several, or (null) everyone. They are named as world.people names them.
    if (w.to !== undefined) {
      const who = w.to === null ? null : (Array.isArray(w.to) ? w.to as unknown[] : [w.to]).filter((v): v is string => typeof v === 'string' && v.length <= 24).slice(0, FOR_MOST)
      if (w.to !== null && !who!.length) wrong('who an offer is for is to: an id of world.people, a list of them, or null for everyone')
      else next.to = who
    }
    offers.set(at, next)
    said()
  }
  /** What a look from a place along a way meets first: someone's body, or a cell. Null for the sky. `skip` is whoever is looking. */
  const meets = (from: number[], to: number[], skip: Person | null, ruleId: string): Met | null => {
    const long = Math.hypot(...to)
    if (!(long > 0)) return null
    const d = to.map((v) => v / long), cell = look(from, d)
    let best: Met | null = cell.at ? { kind: 'cells', at: cell.at, far: cell.far, material: cell.kind & 15 } : null
    const flat = d[0] * d[0] + d[2] * d[2]
    for (const p of folk.values()) {
      if (p === skip) continue
      // The body as an upright post: where the look passes nearest its middle, seen from above, and how high it is there.
      const dx = p.at[0] - from[0], dz = p.at[2] - from[2]
      const t = flat > 1e-9 ? (dx * d[0] + dz * d[2]) / flat : (d[1] > 0 ? p.at[1] - from[1] : p.at[1] + tall - from[1]) / d[1]
      if (!(t > 0) || t > (best?.far ?? 800)) continue
      const off = Math.hypot(from[0] + d[0] * t - p.at[0], from[2] + d[2] * t - p.at[2]), high = from[1] + d[1] * t - p.at[1]
      const height = p.down > clock() ? tall / 3 : tall
      if (off > GIRTH || high < 0 || high > height) continue
      best = { kind: p.rule ? 'actor' : p.seat ? 'seat' : 'page', id: p.rule === ruleId ? p.short : p.by, name: p.name, mine: p.rule === ruleId, at: p.at.map(Math.round), far: Math.round(t), up: Number(Math.max(0, Math.min(1, high / tall)).toFixed(2)) }
    }
    return best
  }
  /** How far a place is from someone, chest to chest, cells. */
  const near = (p: Person, at: number[]) => Math.hypot(at[0] - p.at[0], at[1] - p.at[1], at[2] - p.at[2])
  return {
    offer,
    /** A rule is gone: so is what it offered. */
    dropped(ruleId: string) {
      let any = false
      for (const [at, o] of offers) if (o.rule === ruleId) { offers.delete(at); any = true }
      if (any) said()
      any = false
      for (const [at, o] of shows) if (o.rule === ruleId) { shows.delete(at); any = true }
      if (any) shown()
    },
    show,
    /** Someone picked from a choice a rule shows them: {by, rule, id, pick}. Says why not, or nothing. */
    pick(m: { by: string; rule: string; id: string; pick: unknown }) {
      const o = shows.get(`${m.rule}/${m.id}`), p = folk.get(m.by), now = Date.now()
      if (!o?.choice) return 'no choice of that name is shown'
      if (!p || p.rule) return 'nobody of that name has a body here'
      if (o.to && !o.to.includes(m.by)) return 'that is not shown to you'
      if (!o.choice.some((c) => c.id === m.pick)) return 'that is not one of the picks'
      const count = acted.get(m.by)
      if (!count || now - count.since > 1000) acted.set(m.by, { since: now, n: 1 })
      else if (++count.n > ACTS_A_SECOND) return 'too many things done in a second'
      hear(o.rule, 'pick', { by: m.by, name: p.name, show: o.id, pick: m.pick, at: p.at.map(Math.round) })
      return ''
    },
    meets,
    /** Someone did something that was offered: {by, rule, id, phase, from, to}. Says why not, or nothing. */
    // (`from` and `to` are taken for three numbers each: the server's word.)
    act(m: { by: string; rule: string; id: string; phase?: unknown; from: number[]; to: number[] }) {
      const o = offers.get(`${m.rule}/${m.id}`), p = folk.get(m.by), now = Date.now()
      if (!o) return 'nothing of that name is offered'
      if (!p || p.rule) return 'nobody of that name has a body here'
      if (o.to && !o.to.includes(m.by)) return 'that is not offered to you'
      const count = acted.get(m.by)
      if (!count || now - count.since > 1000) acted.set(m.by, { since: now, n: 1 })
      else if (++count.n > ACTS_A_SECOND) return 'too many things done in a second'
      if (acted.size > 4096) acted.clear()
      const phase = o.hold ? (m.phase === 'up' ? 'up' : 'down') : 'tap'
      const e: Acted = { by: m.by, name: p.name, action: o.id, phase, at: p.at.map(Math.round), from: m.from.map((v) => Number(v.toFixed(1))), to: m.to.map((v) => Number(v.toFixed(3))) }
      // Aimed or not, the rule is told what was ahead: a wave has someone it was at.
      e.met = meets(m.from, m.to, p, o.rule)
      // The eye may be behind its person's shoulder, and its line passes beside whoever stands right in front of them:
      // a blow at under a metre met the street beyond. So when the line met nobody at all, the nearest body within arm's
      // length, in front of them and on their level, is who was met. Whoever the line did meet, however far, stands.
      // Not for a look steeply up or down, which is at the sky or the ground; nor through a wall.
      const flat = Math.hypot(m.to[0], m.to[2])
      if (flat > 0.7 * Math.hypot(...m.to) && !(e.met && e.met.kind !== 'cells')) {
        let best = null as Person | null, least = ARM
        for (const q of folk.values()) {
          if (q === p || q.gone) continue
          const dx = q.at[0] - p.at[0], dy = q.at[1] - p.at[1], dz = q.at[2] - p.at[2], far = Math.hypot(dx, dz), dist3 = Math.hypot(dx, dy, dz)
          if (far > least || Math.abs(dy) > tall || (far > 3 && (dx * m.to[0] + dz * m.to[2]) / (far * flat) < 0.4)) continue
          const chest = [p.at[0], p.at[1] + tall * 0.7, p.at[2]]
          const wall = dist3 > 0 ? look(chest, [dx / dist3, dy / dist3, dz / dist3]) : { at: null, far: 0 }
          if (wall.at && wall.far < dist3 - 1) continue
          least = far; best = q
        }
        if (best) e.met = { kind: best.rule ? 'actor' : best.seat ? 'seat' : 'page', id: best.rule === o.rule ? best.short : best.by, name: best.name, mine: best.rule === o.rule, at: best.at.map(Math.round), far: Math.round(least), up: 0.7 }
      }
      // How far off a body is is told from the one who did it, not from an eye that may be three metres behind them.
      if (e.met && e.met.kind !== 'cells') e.met.far = Math.round(near(p, e.met.at))
      // What was in the hand when it was done: the thing used.
      const inHand = using(m.by)
      if (inHand) e.using = inHand
      hear(o.rule, 'act', e)
      return ''
    },
  }
}
