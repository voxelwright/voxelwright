// The cars the played check's driver (test/lib/key-driver.mjs) can see round it. Checked without a page in
// intro-pacing.mjs, and self-contained: its source goes to the page.

/** A car that is traffic: not the police's, and not a struck one left standing, which is there whether the street is or not. */
export const isTraffic = (c) => !c.police && c.wait !== 'struck'

/**
 * Every car within `r` of a place but our own (`own`, the thing ridden): the street's, and the struck ones left standing
 * with nobody in them, which its snapshot leaves out. The driver pushed against one of those for half a minute.
 */
export function carsBy(e, own, x, z, r) {
  // Ours by what it is, not by its model: the one it hit was the same model.
  const mine = e.street.carOfThing(own.id)?.id, cars = e.street.snapshot(x, z, r, 'extent').filter((c) => c.id !== mine), known = new Set(cars.map((c) => c.id))
  for (const o of e.alive.things) {
    const c = o.alive && o !== own && e.street.carOfThing(o.id), w = c && !known.has(c.id) && e.alive.where(o)
    if (!w || Math.hypot(w.at[0] - x, w.at[2] - z) >= r + o.size[0] / 2) continue
    cars.push({ id: c.id, modelId: o.name, x: w.at[0], y: w.at[1] - o.size[1] / 2, z: w.at[2], heading: Math.atan2(w.front[2], w.front[0]), v: Math.abs(o.state?.speed ?? 0), long: o.size[0], wide: o.size[2], wait: 'struck', emergency: c.emergency })
  }
  return cars
}
