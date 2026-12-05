# Curves, easing, noise, randomness and sampling

Read with [../reference.md](../reference.md) rules 6 and 10 to 13. Quotes are from sources in [../sources.md](../sources.md).
Rate-independent smoothing is `simulation-numerics` rule 5; it is only pointed to here.

## Curves and splines

- **Bézier** curves come from repeated linear interpolation (de Casteljau): "Between each pair of consecutive
  control points, we interpolate according to the fraction t", level after level until one point is left
  (3D Math Primer). Stable and easy to split.
- **Catmull–Rom** passes through its control points. The knots follow `t(i+1) = t(i) + |P(i+1) − P(i)|^α`:
  `α = 0` uniform, `α = 0.5` centripetal, `α = 1` chordal. Yuksel, Schaefer and Keyser prove that "centripetal
  parameterization is the only parameterization in this family that guarantees that the curves do not form
  cusps or self-intersections within curve segments". Lanes and rails from map data have uneven point spacing,
  which is exactly where uniform Catmull–Rom loops.
- **Continuity.** "A C1 curve has a continuous first derivative, which means the velocity doesn't jump"; G1
  only keeps tangents parallel, so "the discontinuity is purely a change in speed, not a change in direction"
  (3D Math Primer). A camera or a car on a G1-only path keeps its heading but lurches in speed at each knot.
- **Arc length.** For a cubic Bézier "there is no closed form" for length, and fixed steps in `t` do not give
  fixed distances. The fix is a table: sample `t`, accumulate distance, then look up `t` from distance and
  interpolate (Pomax, *A Primer on Bézier Curves*). Anything that moves along a curve at a speed in cells/s needs
  this; equal `t` steps are only for drawing.
- Freya Holmér's talk on spline continuity was reachable only as a video page (title and description), so
  nothing is quoted from it.

## Interpolation and easing

- `smoothstep(a, b, x)`: "remap x to (x-a)/(b-a) and clamp to the 0 to 1 range" first. The cubic
  `x²(3 − 2x)` is C1; the quintic `x³(x(6x − 15) + 10)` is C2 (Quilez, *smoothsteps*). Forgetting the clamp
  makes a cubic overshoot outside [0, 1].
- Penner's easing functions take `(t, b, c, d)`: time, beginning value, total change, duration, and normalise
  `t/d` to [0, 1] before shaping (Penner, *Tweening*). Every ease is a function of a fraction; clamp the fraction.
- Smoothing toward a moving target each frame: `lerp(a, b, 1 − exp(−λ·dt))`. `lerp(a, b, r)` depends on frame
  rate, and `lerp(a, b, r·dt)` "can now potentially go over 1" (Driscoll). This belongs to
  `simulation-numerics` rule 5; flag it here only when you see it in camera or UI code.
- A critically damped spring "will reach equilibrium as fast as possible without oscillating" (Juckett); its
  exact update has a closed form with no branches (Holden, *Spring-It-On*), a better follower than a chain of
  lerps when velocity must stay continuous.
- Shaping without kinks: replacing `max(x, e)` or `abs(x)` with a smooth blend avoids a crease where the
  derivative jumps (Quilez, *functions*). It matters when the output feeds lighting or motion.

## Noise

- **Value noise** (what `hash::noise` is) interpolates random values at lattice corners; **gradient noise**
  interpolates random gradients. Both have analytic derivatives that are "much faster and more accurate than the
  central differences method" (Quilez, *morenoise*, *gradientnoise*): compute normals from them rather than from
  three extra samples.
- **The fade.** Perlin's original `3t² − 2t³` has second derivative `6 − 12t`, "not zero at either t=0 or t=1",
  which "creates second order discontinuities across the coordinate-aligned faces"; they show when "a
  Noise-displaced surface is shaded". The fix is `6t⁵ − 15t⁴ + 10t³`, with "zero first and second derivatives
  at both t=0 and t=1" (Perlin 2002). `hash::noise` uses the cubic. That is fine for a height or a choice, and
  shows as creases when its derivative drives lighting.
- **Gradients.** Perlin 2002 picks the 12 directions from a cube's centre to its edges, avoiding "the main axis
  and long diagonal directions" that clump.
- **fBm.** Sum octaves, doubling frequency and multiplying amplitude by `G = 2^(−H)` each time; `H`, the Hurst
  exponent, sets roughness (Quilez, *fbm*).
- **Domain warping.** Evaluate `f(p + h(p))`, with `h` itself noise (Quilez, *warp*). Cheap variety for terrain
  and facades.
- **Determinism.** `hash.rs` builds noise from integer hashes with "nothing but adds and multiplies (no sine,
  whose last digit differs between machines)" (its header). A hash built on `sin` or float `fract` gives no such
  promise: keep it to looks that no two machines compare. Anything another player, a replay or a later load
  must reproduce comes from the integer hash.

## Random numbers

- `Math.random`'s seed "cannot be chosen or reset by the user" (MDN). It cannot reproduce a world or a replay.
- Prefer a hash of `(position, seed)` (counter-based) over a stateful generator for world content: the answer
  does not depend on the order things were generated in, so sectors made by different workers agree.
- **Hash quality.** Jarzynski and Olano (JCGT 2020) test GPU hashes against BigCrush and list, from fastest to
  best, for 1 → 1: `iqint1, pcg, xxhash32, pcg3d, pcg4d`; for 3 → 1: `pcg3d16, xxhash32 multibyte3, pcg3d,
  pcg4d`. Use one of these when a new hash is needed on the GPU.
- **LCG low bits.** With a power-of-two modulus, "the period of the bth bit … is 2^b": only the high bits are
  good (O'Neill, PCG). Take high bits, as `hash::unit` does (`>> 8`).
- **Modulo bias.** `rand() % N` is biased when `N` does not divide the range; "a bounded range of less than 2^24
  has a bias of less than 0.5% but above 2^31 the bias is 50%" (O'Neill, *bounded rands*). `hash::pick` is
  fine for small ranges.
- **To a float in [0, 1).** Use the top bits that fit the mantissa: for a double, `(x >> 11) · 2⁻⁵³` (Vigna); for
  an `f32`, the top 24 bits over 2²⁴, as `hash::unit` does. `gpu.ts` `chance` runs the same hash but divides all
  32 bits by 2³², so it differs from `hash::unit` for the same input by less than 2⁻²⁴. Harmless as a threshold
  on one side; wrong wherever the page and the core must make the same choice (`chance(...) < p` against
  `unit(...) < p` disagree when the value lands between them).

## Sampling and filtering

- "As long as the frequency of uniformly spaced sample points is greater than twice the maximum frequency present
  in the signal, it is possible to reconstruct the original signal perfectly"; below that, high frequencies
  reappear as "aliases" (PBRT, sampling theory).
- Mipmaps prefilter a texture into a pyramid, each level half the resolution, so a wide footprint costs a few
  lookups (PBRT).
- Procedural patterns have no mipmaps. To remove aliasing, remove "frequencies in texture functions that are past
  the Nyquist limit": filter analytically over the pixel footprint, replace too-fine terms with their average, or
  supersample (PBRT, texture antialiasing). In practice: fade an octave or a pattern out as its period drops
  below about two pixels.
- Temporal anti-aliasing, upscaling and denoisers belong to the rendering skills (#357).
