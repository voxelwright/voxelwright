// The kinds of frame in a world's stream (serve.mjs says what each carries): for every reader of it, a page's link.ts
// and the door (door.mjs) among them.
export const LOG = 1, STATE = 2, ECHO = 3, NOW = 4, HERE = 5, SAID = 6, LIVING = 7, OFFERS = 8, SHOWN = 9, PLUGGED = 11, BODIES = 12, BLOW = 13, GROUND = 14, SHOTS = 16
/** A LOG frame, deflated, for a page that said it can read one (`stream?packed=1`): the length of its words in bytes, then the words as `deflate-raw`. */
export const PACKED = 17
/** The most words, in bytes, a PACKED frame may come to: a few bytes from a stranger's server could else fill a page's memory again and again. */
export const PACKED_MOST = 8 << 20
/**
 * How things are now: for a reader that is behind, a newer one takes the place of one that waits, thing by thing and
 * person by person (serve/newest.mjs). Every other kind is said once and is never passed over, a blow least of all:
 * health is kept by the page it hits, and nothing says it again.
 */
export const REPLACED: ReadonlySet<number> = new Set([STATE, HERE, SHOWN])
