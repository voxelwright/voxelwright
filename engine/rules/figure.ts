// What a page says of its own figure in the telling of where it is (POST /world/here, #2447), as the world's server
// takes it: anyone may send anything, so each field is taken only in the one shape it has, and left out where it is not.
// Which bodies there are is a matter for the pages (page/player-look.ts): each draws those it has.

const SKIN = /^[a-z0-9]+(-[a-z0-9]+)*$/
/** The body someone wears, by the name of its file, or null if it is not one. */
export const skinTold = (v: unknown): string | null => (typeof v === 'string' && v.length <= 40 && SKIN.test(v) ? v : null)

/** What a figure is doing: the same check a page makes of what it is told. */
export { actTold } from '../page/act.ts'
