// How long the opening leaves a player with nothing to decide, read off its own events. Used on the stand-in street
// (test/intro-pacing.mjs) and on a real drive through the loaded city (test/sf-intro-play.mjs).

/** What opens something to decide, and what settles it. One that nothing settles is the moment it happens, no more. */
const OPENS = {
  barricade: ['smash', 'threaded'], gate: ['smash', 'threaded'],
  flank: ['squeeze', 'broke', 'boxed'], squeeze: ['box', 'broke', 'boxed'], box: ['broke', 'boxed'],
  pincer: ['ramp'], ramp: [], slow: ['passed'], bend: [], cutoff: ['downtown'], downtown: ['boost'], boost: [], turn: [],
  // The set pieces' own (intro/set-pieces.ts), when they are in the run.
  drop: [], through: [], jump: [], print: [],
  // No line to follow from here: which street, and where to stop, is the player's to pick until the police lose the car.
  hide: ['lost', 'clear', 'wreck', 'boxed'],
  // Out of sight: whether to stay put is decided until the sweep ends or a cruiser sees the car.
  lost: ['clear', 'flank'],
}
/** An obstacle is laid up to 325 m off. It is a thing to decide only from where its prompt shows, this long before. */
const SEEN_S = 4
/** Nothing is being decided for longer than this without something new: driving about with the police behind is a wait. */
const DECIDE_S = 12

/** What ends a try that failed: the hold on the picture after it is the game's, not a wait in the chase. */
const FAILED = ['wreck', 'boxed']

/**
 * When the screen asked the player to answer a cruiser, out of `looks` (each { t in ms, text: [title, detail] }): spans [from, to] in seconds. A press
 * that the police give up says nothing in the events, so run 39 and run 43 were told seven seconds of "Cruiser on your right" as nothing to decide.
 */
export function askedFor(looks) {
  const out = []
  let on = null
  for (const l of looks) {
    const asks = /^(Cruiser on your|Shake them off|Boxing you in|Cops closing in)/.test(l.text?.[0] ?? '')
    if (asks && on) on[1] = l.t / 1000; else if (asks) out.push(on = [l.t / 1000, l.t / 1000]); else if (l.text) on = null
  }
  return out
}

/**
 * The longest such stretch of a run with retries in it: each try by itself, from the wheel (or the retry that gave it
 * back) to what ended it. A dull stretch before a retry was played like any other.
 */
export function longestWaitOfTries(events, busy = []) {
  let worst = null
  for (let from = 0; from < events.length;) {
    const next = events.findIndex((e, i) => i > from && e.kind === 'retry'), end = next < 0 ? events.length : next
    const failed = next < 0 ? -1 : events.findLastIndex((e, i) => i > from && i < next && FAILED.includes(e.kind))
    const played = events.slice(from, failed < 0 ? Math.min(end + 1, events.length) : failed + 1)
    // Put back where the hiding began, the player picks a street again, with the cruisers behind, as the first time.
    const again = from && played[0].note === 'hide' ? [{ ...played[0], kind: 'hide' }] : []
    const w = longestWait(from ? [{ ...played[0], kind: 'handover' }, ...again, ...played.slice(1)] : played, busy)
    if (!worst || w.wait > worst.wait) worst = w
    from = end
  }
  return worst
}

/**
 * The longest stretch with nothing to decide, from the wheel to the escape (or the run's end): seconds, and where.
 * `busy` is what a real drive has beyond its events: spans [from, to] with a cruiser against the car, shoving it.
 */
export function longestWait(events, busy = []) {
  const from = events.find((e) => e.kind === 'handover')?.t ?? 0, to = events.find((e) => e.kind === 'clear')?.t ?? events.at(-1).t
  const open = [[from, from], ...busy.filter(([a, b]) => b > from && a < to).map(([a, b]) => [Math.max(a, from), Math.min(b, to)])]
  const settled = new Set()
  for (const [i, e] of events.entries()) {
    const by = OPENS[e.kind]
    if (!by || e.t < from || e.t > to) continue
    const j = events.findIndex((x, k) => k > i && !settled.has(k) && by.includes(x.kind) && (!['barricade', 'gate'].includes(e.kind) || !x.note || x.note === e.kind))
    const end = j < 0 ? e.t : events[j].t, gate = ['barricade', 'gate'].includes(e.kind)
    if (j >= 0 && gate) settled.add(j)
    open.push(gate ? [Math.max(e.t, end - SEEN_S), end] : [e.t, Math.min(end, e.t + DECIDE_S)])
  }
  open.push([to, to])
  open.sort((a, b) => a[0] - b[0])
  let worst = { wait: 0, from, to: from }, last = from
  for (const [a, b] of open) { if (a - last > worst.wait) worst = { wait: a - last, from: last, to: a }; last = Math.max(last, b) }
  return worst
}
