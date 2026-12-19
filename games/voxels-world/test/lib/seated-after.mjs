// What the frames after a retry say about the driver and the view, for the played check's bail-out (sf-intro-play.mjs
// --bail). Checked without a page in intro-pacing.mjs.

/**
 * Judges `frames` ({ t, car, tumbling, on, away }, t in ms and `away` in metres from the view to the car) over the `seconds`
 * from a retry at `from`. `left` is the car got out of. The first `handOver` s are the hand-over's own for the driver, and
 * the first `settle` s the camera's to come to the new car. Returns what is wrong, nothing if all is well: a window with
 * no frames, or one that ends early, is wrong, not well.
 */
export function seatedAfter(frames, { from, left, seconds = 3, handOver = 0.1, settle = 0.5, most = 15 }) {
  const wrong = [], upTo = from + seconds * 1000, within = frames.filter((f) => f.t >= from && f.t <= upTo)
  const gaps = [from, ...within.map((f) => f.t), upTo].map((t, i, all) => (i ? t - all[i - 1] : 0)), gap = Math.max(...gaps)
  if (gap > 500) wrong.push(`${(gap / 1000).toFixed(1)} s of the ${seconds} s have no frames`)
  const seated = within.filter((f) => f.t >= from + handOver * 1000), car = seated.at(-1)?.car
  if (!car || car === left) wrong.push(`the car was not made again (${left}, then ${car})`)
  const loose = seated.find((f) => f.car !== car || f.tumbling || f.on)
  if (loose) wrong.push(`${((loose.t - from) / 1000).toFixed(2)} s after the retry: car ${loose.car}${loose.tumbling ? ', tumbling' : ''}${loose.on ? ', on foot' : ''}`)
  const viewed = seated.filter((f) => f.t >= from + settle * 1000), lost = viewed.find((f) => !Number.isFinite(f.away) || f.away > most)
  if (!viewed.length) wrong.push('no frame to judge the view by')
  if (lost) wrong.push(`${((lost.t - from) / 1000).toFixed(2)} s after the retry the view is ${Number.isFinite(lost.away) ? `${lost.away.toFixed(1)} m` : 'nowhere'} from the car`)
  return { wrong, car, frames: viewed.length, away: viewed.length ? Math.max(...viewed.map((f) => f.away)) : null }
}
