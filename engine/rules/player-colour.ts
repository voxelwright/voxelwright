// A player's own colour (#2447): on the map, on the name over their head and in the list of who is here, the same on every
// page. It is worked out from what the world knows them by, by the pages (presence.ts) and by the door (door.mjs), which
// tells it with the list of names so that no one's id is in that list. Pure, and small enough for either.

/** Colours that stand apart from each other on the map, by night and by day, and from the orange-red of the player's own arrow. */
export const COLOURS = ['#ff9f1c', '#2ec4b6', '#e71d73', '#9bdb4d', '#4cc9f0', '#f7d002', '#b388ff', '#ff9ecb']

/** A number of its own for a name, so that a name always looks the same person. @param {string} name */
export const seedOf = (name: string) => { let h = 2166136261; for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return h | 0 }

/** @param {string} by @returns {string} */
export const colourOf = (by: string): string => COLOURS[(seedOf(by) >>> 0) % COLOURS.length]
