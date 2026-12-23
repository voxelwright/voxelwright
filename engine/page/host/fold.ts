// @ts-nocheck
// SPIKE (#2447, hosting): serve/fold.mjs in a hosted world: it never folds. The work itself (`fold`) is the core's and
// knows no files; what stands round it does (a thread that reads the world's file and writes another). Until that half
// is a seam, a hosted world's log only grows.
export const FOLD_LEAST = Infinity, FOLD_APART = 1e9, foldNext = () => Infinity
export const folded = () => { throw new Error('a hosted world is not folded yet') }, install = folded, sweep = () => {}
