// The front page's sky (#2288). It opens by night for everyone (the owner, 22 December 2026), and the live city opens in the
// same one: `HOURS.night` is the hour of games/voxels-world/places/sf/landing/sky.ts `OPENS_AT`, and
// games/voxels-world/test/landing-home.mjs holds the two to each other. The Time fader moves it from there.

/** A still of the city, by the part of the day it shows. */
export type Still = keyof typeof HOURS;

/** The hour each still was photographed at (scripts/stills.ts), 0 to 24. */
export const HOURS = { night: 21.5, evening: 17.25, day: 13.5, morning: 8 };

/** The still nearest an hour set by hand. */
export function stillAt(hour: number): Still {
  return hour < 6.25 || hour >= 18.75 ? "night" : hour < 10.5 ? "morning" : hour < 15.5 ? "day" : "evening";
}
