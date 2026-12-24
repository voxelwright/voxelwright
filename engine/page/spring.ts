// A damped spring stepped exactly (#2590): x'' = -k x - c x', x its offset from where it rests.
//
// Stepped the plain way (the push times the frame, then the speed times the frame) a spring gains on itself once a
// frame is long: the eye's dip on landing doubled every frame over 77 ms and took the camera to orbit. This is the
// spring's own solution over the step, so it settles whatever the frame, and moves alike at 30 and at 165 a second.
// Import-free and allocation-free: the pair is the caller's.
// Strictly erasable TypeScript (Node strips the types).

/** Steps `s` (offset, speed) by `dt` seconds under stiffness `k` (1/s²) and damping `c` (1/s). */
export function stepSpring(s: [number, number] | Float64Array, k: number, c: number, dt: number): void {
  if (!(dt > 0)) return
  const x = s[0], v = s[1], half = c / 2, d = k - half * half, e = Math.exp(-half * dt)
  // cos and sin/w of the swing; under it (d < 0) the hyperbolic pair; at the edge between them, 1 and dt.
  let cos = 1, sin = dt
  if (d > 1e-6) { const w = Math.sqrt(d); cos = Math.cos(w * dt); sin = Math.sin(w * dt) / w }
  else if (d < -1e-6) { const w = Math.sqrt(-d); cos = Math.cosh(w * dt); sin = Math.sinh(w * dt) / w }
  s[0] = e * (x * cos + (v + half * x) * sin)
  s[1] = e * (v * cos - (k * x + half * v) * sin)
}
