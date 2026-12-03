# Smoke, explosions and fire's look

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md). Fire's
simulation belongs to the core lanes (#353); this is about how it looks.

## Grids and stable fluids

- Stam (1999) proposed "an unconditionally stable model", and warned it "suffers from too much numerical
  dissipation, i.e., the flow tends to dampen too rapidly".
- Fedkiw, Stam and Jensen (2001) add vorticity confinement to "inject the energy lost due to numerical dissipation
  back into the fluid": `f_conf = ε h (N × ω)`, with ε > 0 setting how much small-scale detail returns, and the grid
  spacing h keeping it correct as the grid is refined.
- Harris (GPU Gems ch. 38): semi-Lagrangian advection is "stable for arbitrary time steps and velocities"; Jacobi
  iterations are cheap on a GPU; a box of fluid with no-slip velocity and pure Neumann pressure at its walls. For
  pressure, "we typically use 40 to 80 Jacobi iterations", and "It is not a good idea to go below 20 iterations,
  because the error is noticeable".
- Ours (`smoke-grid.ts`): 32³ cells of 0.8 m on the CPU, buoyancy, wind, damping 0.35, velocity clamp 14, 3
  Gauss-Seidel SOR iterations at ω = 1.5 warm-started from the last step, advection of density and temperature but
  not of velocity, decay 0.06 and 0.32 per second, solids from the core. That is closer to a buoyant flow field than
  to a fluid: no self-advection means no rolling vortices, and 3 iterations leave divergence. It may be enough for
  indoor smoke pooling under ceilings and venting through windows, which is what it is for; judge it there.
- If it must look more like smoke: advect velocity, add confinement, and raise iterations, in that order. If it
  must cost less: shrink the active box (it already tracks one) before the grid.

## Billows and explosions

- Ours: an explosion is three groups of icospheres (cap 46, stem 14, skirt 24) whose pose, roll, cooling and
  dissolve are functions of age: the skirt goes from 1.3 to 3.6 s, the stem 3.2 to 7.4 s, the cap 4.2 to 9.4 s, all
  by 11.5 s; radius `min(46, r (0.45 + 1.05 (1 − e^(−2.2·age)) + 0.10·age))`. A fire column follows after 2.2 s.
  Puffs add the flash (0.12 s), the heart (1.1 to 1.5 s), fireballs and dust.
- Shape over time: the Riot style-guide summary puts the peak "within the first quarter of the effect's lifespan"
  and ends with "a smooth, rhythmic fade-out period where particles dissolve cleanly so the ground canvas is
  immediately restored". For an 11.5 s explosion, that means the brightest moment in the first 3 s and the ground
  readable well before the cap dissolves. Check that against the flash and heart, which live under 1.5 s.
- Schneider's powder term for clouds (dark edges facing the light) and Beer's law apply to billows as well if they
  are ever lit as a medium rather than shaded as a surface.

## Fire's look

- Fire is emissive and lights its surroundings. Ours: fire puffs peak near `(5.8, 2.9, 0.42)` with emission-absorption
  optical thickness (`fireOpac`) so overlapping flames converge instead of clipping flat white-yellow, billow fire peaks
  near `(3.5, 2.5, 1.2)` inside crevices while outer lobes cool to dark soot, flame tongues draw within 24 m, and up to
  6 merged lights come from hot puffs (heat ≥ 0.16), plus GI injection from burning cells (`giFlames`).
- Lights must follow what is seen. A fire's light comes from puffs over the heat cutoff: flame puffs spawn at heat 0.44 and
  light, the occasional ambient glow puff (heat 0.11) does not. When billows are enabled, a blast's light comes from its
  primary flash (heat 1) and two inner ember puffs (heat 0.42), without stacking redundant fireball billboards over the
  3D billows.
- Smoke is lit, fire is not shadowed: puffs sample the sun map and local lights; billows and tongues do neither, so
  billow smoke glows the same in a building's shadow as in the sun.

## Light from effects

- Budget them like any other light (`lights.ts` `TIER` extra lights 3, 8, 14 by preset) and give them the same
  falloff as street lamps (`rendering` rule 13).
- A flash shorter than a frame or two at 30 fps (0.12 s is about 4 frames) is still seen; one shorter than a frame
  may not be. Tie a flash's life to frames seen, not only to seconds, when the frame rate is low.
- Flashes repeated by automatic weapons or chained blasts fall under the flash limits in
  [marks-and-screen.md](marks-and-screen.md).
