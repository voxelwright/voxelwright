// Where the time goes on the drive to Mack's: what the street made the car wait for, apart from what the driver chose.
// Reads the looks that test/lib/key-driver.mjs records. Checked without a page in intro-pacing.mjs.
import { standingTransit } from './street-manners.mjs'

/** Slower than this (m/s) is standing, and slower than `SLOW` is not getting on with it. */
const STANDS = 1.5, SLOW = 8

/** Whose doing it is that the car at look `l` gets no further: its driver's, if it stands in the oncoming lane, and else nobody's that this can say. */
export const whoseFault = (l) => (l?.far ? 'the DRIVER of this check stands in the oncoming lane, which says nothing of the street' : 'in its own lane: look at what holds the street')

/** What the car stands for at one look, as `downtime` names it, or '' if it moves. */
export function waitsFor(l) {
  if (l.v >= STANDS) return ''
  // Getting itself out of a tight place, whatever is round it.
  if (l.way) return 'own'
  // In the lane of those who come the other way, whoever it stands by: it drove there. Run 41 was two minutes there, told as red lights and traffic.
  if (l.far && l.by) return 'own'
  const c = l.by && l.free < 80 && Math.abs(l.by.v) < 15 ? l.by : null, stuck = c && (c.wall || c.parked || c.wait === 'struck')
  const red = l.light !== undefined && (!c || !c.wait || c.wait === 'lights' || c.wait === 'queue')
  return l.backing || stuck ? 'own' : c && standingTransit(c) && c.wait === 'bus stop' ? 'transit' : red ? 'red' : c ? 'traffic' : 'own'
}

/**
 * Seconds of `looks` (each { t in ms, v in m/s, light, by, free, backing }) by what the car waited for:
 * `red` at a light, or in the queue for one (a player may drive through it; this driver never does), but not behind a car
 * that itself waits for another car or a person there: that is a lock, and it lasts through the green; `transit` behind a bus
 * at its stop; `traffic` behind any other car that stands; `own` everything the driver chose itself. `slow` is the time
 * on the move below 8 m/s, and `longest` the longest single stop, with where and why.
 */
export function downtime(looks) {
  const out = { total: 0, red: 0, transit: 0, traffic: 0, own: 0, slow: 0, longest: { s: 0, why: '', at: null } }
  let stop = null
  const ends = () => { if (stop && stop.s > out.longest.s) { const { by, ...rest } = stop; out.longest = { ...rest, why: Object.entries(by).sort((a, b) => b[1] - a[1])[0][0] } } stop = null }
  for (let i = 1; i < looks.length; i++) {
    const l = looks[i - 1], s = (looks[i].t - l.t) / 1000
    out.total += s
    const why = waitsFor(l)
    if (!why) { if (l.v < SLOW) out.slow += s; ends(); continue }
    out[why] += s
    stop ??= { s: 0, at: l.at, by: {} }
    stop.s += s; stop.by[why] = (stop.by[why] ?? 0) + s
  }
  ends()
  return out
}
