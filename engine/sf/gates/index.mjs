// The output gates (#584): one module per check, one line each here. Every module exports
// `gate = { id, defects, reads: 'bake' | 'capture' | 'oracle', run }`, and `run({ id, bakeDir, captureDir, oracleDir })`
// returns `{ status: 'pass' | 'fail' | 'unmeasured' | 'n/a', measure, limit, where, note }` (see `run.mjs`).
export const GATES = Object.freeze([
  (await import('./lamp-amber.mjs')).gate,
  (await import('./oracle-crumple.mjs')).gate,
  (await import('./oracle-grille-paint.mjs')).gate,
])
