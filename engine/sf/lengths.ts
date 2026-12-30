// Lengths without garbage (#2590): esbuild options that put `hypot.js` in the place of every `Math.hypot` of a bundle, so
// the source says what it means and nobody has to know which function is hot.
import { fileURLToPath } from 'node:url'

export const LENGTHS = { define: { 'Math.hypot': '__vwHypot' }, inject: [fileURLToPath(new URL('hypot.js', import.meta.url))] }
