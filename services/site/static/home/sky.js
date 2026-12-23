// The front page's one rule for its sky (#2288): which of its stills stands before the live city, and in which sky the
// city opens behind it. generator/home.mjs writes `skyOf` and `stillOf` into the page's head as they stand here, so the
// right picture is asked for before any file of the page's own; home.js uses them after. Both must hold nothing from
// outside themselves. The live view's half is `opensWith` (games/voxels-world/places/sf/landing/sky.ts): the two are
// held to each other by engine/test/landing-home.mjs.

/** The sky a visitor chose here before, else the city by night, whatever the system's theme or the blog's. */
export function skyOf(kept) {
  return kept === "light" || kept === "dark" || kept === "sf" ? kept : "dark";
}

/**
 * The still for a sky: Light's quarter past five and Dark's half past nine are photographed as they are; "SF now" takes
 * the one whose sun stands nearest San Francisco's at `now` (Meeus, as places/sf/almanac.ts reckons it).
 */
export function stillOf(sky, now) {
  if (sky === "dark") return "night";
  if (sky === "light") return "evening";
  const R = Math.PI / 180, d = now / 864e5 - 10957.5, m = R * (357.5291 + 0.98560028 * d);
  const l = m + R * (1.9148 * Math.sin(m) + 0.02 * Math.sin(2 * m) + 0.0003 * Math.sin(3 * m) + 102.9372) + Math.PI;
  const e = R * 23.4397, dec = Math.asin(Math.sin(e) * Math.sin(l));
  const h = R * (280.16 + 360.9856235 * d - 122.4194) - Math.atan2(Math.sin(l) * Math.cos(e), Math.cos(l));
  const up = Math.sin(R * 37.7749) * Math.sin(dec) + Math.cos(R * 37.7749) * Math.cos(dec) * Math.cos(h);
  return up < 0 ? "night" : up > 0.42 ? "day" : Math.sin(h) < 0 ? "morning" : "evening";
}

/** The hour each still was photographed at (scripts/stills.mjs), 0 to 24. */
export const HOURS = { night: 21.5, evening: 17.25, day: 13.5, morning: 8 };

/** The still nearest an hour set by hand. */
export function stillAt(hour) {
  return hour < 6.25 || hour >= 18.75 ? "night" : hour < 10.5 ? "morning" : hour < 15.5 ? "day" : "evening";
}

/** The hour San Francisco's clocks say, 0 to 24. */
export function hourInSf(now) {
  const at = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now).split(":");
  return Number(at[0]) + Number(at[1]) / 60;
}
