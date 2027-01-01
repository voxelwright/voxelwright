/** What near-eye.ts is to do with what the player wears and carries (#3165), told from the picture alone: gone under half of the body, back after half a second in a row at three
 *  quarters, or after a second if it had been back for less than two; and at once when they are solid and a weapon is at work. One frame a call, with its time in seconds. */
export function gearRule(): (fade: number, t: number, atWork?: boolean) => boolean {
  let there = true, enough = NaN, back = -Infinity, wait = 0
  return (fade, t, atWork = false) => {
    if (fade < 0.75) enough = NaN
    else if (Number.isNaN(enough)) enough = t
    if (there && fade < 0.5) { there = false; wait = t - back < 2 ? 1 : 0.5 }
    else if (!there && (t - enough >= wait - 1e-6 || fade > 0.9999 && atWork)) { there = true; back = t }
    return there
  }
}
