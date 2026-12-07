// Whether the pack's cars keep to the deck the K3 drives on the I-80 to 101 ramp (#712), judged from samples: the
// K3's road height at each metre it passes, and each police car's height and metre. A racer kept to its line by x and z
// alone could go down to the street beneath, where the two cross. test/sf-intro-chase.mjs feeds it over the drive;
// test/intro-chase.mjs holds it without a GPU.

/** The I-80 to 101 ramp, metres along the route. */
export const RAMP = [5930, 6045]
/** How far a car may be above or below the K3's road at the same metre (cells): a car's height, about. */
export const DECK_SLACK = 25

/**
 * A judge over one drive: `road(m, y)` as the K3 passes metre `m` with its road at height `y` (cells), `car(m, y)` for
 * a police car at metre `m` and height `y`; `result()` says how many cars it judged on the ramp (one within 20 m of a
 * metre the K3 has passed), the most any was off the K3's road (cells), and the ones off the deck.
 */
export function deckJudge(ramp = RAMP, slack = DECK_SLACK) {
  const deck = [], off = []
  let judged = 0, worst = 0
  return {
    road(m, y) { deck.push([m, y]) },
    car(m, y) {
      if (m < ramp[0] || m > ramp[1]) return
      const near = deck.reduce((b, d) => (Math.abs(d[0] - m) < Math.abs(b[0] - m) ? d : b), [Infinity, NaN])
      if (Math.abs(near[0] - m) >= 20) return
      judged++
      worst = Math.max(worst, Math.abs(y - near[1]))
      if (Math.abs(y - near[1]) > slack) off.push({ m: Math.round(m), y: Math.round(y), deck: Math.round(near[1]) })
    },
    result: () => ({ judged, worst, off }),
  }
}
