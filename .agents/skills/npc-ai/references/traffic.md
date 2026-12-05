# Traffic: car following, lane changes, junctions

Our traffic is kinematic: cars ride lanes in `street.ts` and become physics bodies only when woken (see
`vehicle-dynamics` for those). It runs only in a solo San Francisco page.

## Intelligent Driver Model (Treiber, Hennecke, Helbing 2000)

- Acceleration: `dv/dt = a · [1 − (v/v0)^δ − (s*(v, Δv)/s)^2]`.
- Wanted gap: `s* = s0 + s1·√(v/v0) + T·v + v·Δv / (2√(a·b))`, usually `s1 = 0`; `Δv = v − v_lead` (positive
  when closing) and `s` is the bumper-to-bumper gap.
- Table I (motorway): v0 120 km/h (333 cells/s), T 1.6 s, a 0.73 m/s² (7.3 cells/s²), b 1.67 m/s²
  (16.7 cells/s²), δ 4, s0 2 m (20 cells), car 5 m (50 cells).
- traffic-simulation.de's own table: T 1.5 s for cars, "realistic values vary between 2 s and 0.8 s and even
  below"; s0 2 m, "kept at complete standstill, also in queues that are caused by red traffic lights"; a
  "realistic values are 0.8 to 2.5 m/s²" (the demo uses 0.3 to provoke waves); b 3.0 m/s² for cars, "realistic
  values are around 2 m/s²".
- **Integration.** "For the Intelligent-Driver Model, any update time steps below 0.5 seconds will essentially
  lead to the same result." Ballistic update: `x(t+Δt) = x(t) + v(t)·Δt + ½·a·Δt²`, `v(t+Δt) = v(t) + a·Δt` (position from the old
  speed). The required guard: when
  `v + a·Δt < 0`, the update "will lead to negative speeds", and "real drivers will just keep that somewhat too
  low gap until the leader drives again rather than driving backwards"; `v(t+Δt) = 0` and `x(t+Δt) = x(t) − ½·v(t)²/a` (old speed again).
- **Lights and stops** are a standing virtual vehicle of length 0 at the stop line.
- **Ours** (`drive` in `street.ts`): IDM with δ 4, `GATHER = 18` (1.8 m/s², inside the realistic range) and
  `BRAKE = 30` (3.0 m/s², the site's car value), headway `(0.95 + 0.55·caution)·gapMult` (1.17 to 1.72 s with
  caution 0.4 to 1.4 and no rain), jam gap `followGapCells` 18 to 38. Velocity clamped at 0; position
  `s += v·dt` with the new speed on the frame `dt` (semi-implicit Euler); a stop adds nothing, with no
  stopping-point advance. Stop lines enter as obstacles with lead speed 0 (`line`). Extra clamps the
  model does not have: deceleration floor `−3·effBrake` (`effBrake = BRAKE / rf.brakeMult`), speed ceiling `1.05·v0`, and `v ≤ 2·gap` under 5 cells.
  Rain scales brake and gap through `rainDrivingFactors`.

## MOBIL lane changes (Kesting, Treiber, Helbing 2007)

- Safety: the new follower's acceleration after the change `ã_n ≥ −b_safe`; `b_safe` well below the dry maximum
  of about 9 m/s².
- Incentive (symmetric rules): `ã_c − a_c + p·[(ã_n − a_n) + (ã_o − a_o)] > Δa_th`, where c is the changer, n the
  new follower, o the old follower. `p = 0` is selfish; `p = 1` with `Δa_th = 0` maximises the three cars' summed
  acceleration.
- Table 1: `p` 0 to 1, `Δa_th = 0.1` m/s² (1 cell/s²) against "frantic lane hopping", `b_safe = 4` m/s²
  (40 cells/s²), keep-right bias 0.3 m/s² (3 cells/s²) for asymmetric rules; update step 0.25 s, with 0.1 and
  0.01 s giving marginal differences. Lane changes peak near 1 100 /h/km at `p = 0` and 600 at `p = 1`.
- It reuses the car-following model to price a change, so one model drives both.
- **Ours** is not MOBIL: a change starts only when the lane is obstructed for a per-driver reaction time, then
  `isLaneClear` checks oriented-box gaps and time to collision in the target lane, and `stepLateralShift`
  slides across. There is no incentive term (nobody overtakes a slow but moving car) and no braking test on the
  new follower. For mostly one- and two-lane city streets that may be the right trade; say so where it is used.

## Junctions and gridlock

- Ours: fixed-cycle signals (`lightFor`, 60 s cycle, 26 s green, 3 s amber), an amber rule (stop if the stopping
  distance at `0.8·effBrake` fits), stop signs with an occupancy map, left turns yielding to oncoming cars, a local
  detour search, and timeouts that recycle stuck cars.
- What the sources give: lights as standing vehicles (Treiber). No source opened for this skill measures
  junction deadlock handling in games; judge recycling by whether a player can see it (reference.md rule 13).

## Pedestrians and cars

- Ours: crossing walkers and player bodies enter traffic as 6 x 6 cell obstacles; `crosswalkYieldBuffer` widens
  the gap with caution and speed; near misses raise cues. Cars enter the walkers' ORCA as walls and static
  circles. Each side treats the other as an obstacle, never as an agent that answers.
