# Road surfaces

Numbers are from opened sources listed in [../sources.md](../sources.md). Peak μ is the most the tyre gives at
its best slip; sliding μ is a locked or fully sliding wheel. Measurements depend on the method (VTI's values
are at 17 % slip with a Skiddometer), so treat ranges as ranges.

## Friction by surface

| Surface | Peak μ | Sliding μ | Source |
|---|---|---|---|
| Dry asphalt | 1.0 (typical); 1 to 1.3 (Michelin MXV3A, any dry surface); 0.8 to 0.9 (Wong) | 0.75 (Wong) | Chalmers, Michelin, Wong |
| Dry bare road, measured | 0.8 to 1.0 at 17 % slip | — | VTI 911A |
| Wet asphalt | 0.6 (typical); 0.5 to 0.7 (Wong); 0.7 to 0.8 wet bare (VTI) | 0.45 to 0.6 (Wong) | Chalmers, Wong, VTI |
| Gravel | 0.60 | 0.55 | Wong |
| Dry earth road | 0.68 | 0.65 | Wong |
| Packed snow | 0.20 to 0.30 (VTI); 0.20 (Wong); 0.3 (Chalmers) | 0.15 (Wong) | VTI, Wong, Chalmers |
| Loose snow or slush | 0.20 to 0.50 | — | VTI |
| Ice | black ice 0.15 to 0.30, wet black ice 0.05 to 0.10 (VTI); 0.10 (Wong) | 0.07 (Wong) | VTI, Wong |
| Grass | no authoritative value found | — | — |

Grass, sand and mud grip are game design choices until a source is opened. Wet grass is slippery in life *(recall)*.

## Water depth and speed

Wet grip is mostly a matter of how much water and how fast. A single "wet" factor misses both.

Bosch Automotive Handbook (via hpwizard), new tyre, μ at 50 / 90 / 130 km/h:

| Condition | 50 | 90 | 130 |
|---|---|---|---|
| Dry | 0.85 | 0.80 | 0.75 |
| Wet, 0.2 mm water | 0.65 | 0.60 | 0.55 |
| Heavy rain, 1 mm | 0.55 | 0.30 | 0.20 |
| Puddles, 2 mm | 0.50 | 0.05 | 0.00 |

A worn tyre (1.6 mm tread) at 90 km/h: 0.95 dry, 0.20 wet. Tread depth matters most when wet.

Michelin, rough surface, μmax at 60 / 100 km/h: dry 1 / 1; damp 0.8 / 0.7; 1.5 mm water 0.6 / 0.4; 5 mm water
0.5 / 0.1.

## Hydroplaning

Two criteria; do not mix them.

- **NASA, Horne and Dreher (TN D-2056, 1963):** `Vp = 9·√p` knots (`10.35·√p` mph), p the tyre pressure in psi.
  Valid for smooth and closed-pattern treads and water deeper than the grooves. Metric form about `6.34·√p` km/h
  with p in kPa: about 94 km/h at 220 kPa.
- **Michelin (slick tyre):** aquaplaning when `½·ρ·V² = P`: `V = √(P/K)`, K = 500, P in Pa, V in m/s. 2 bar
  gives about 70 km/h. Good modern treads raise this to about 100 km/h (K ≈ 250).

For a game: grip that collapses toward zero above a speed that depends on water depth, then returns as the car
slows, is the recognisable behaviour.

## Temperature

- Tread rubber is designed to work near its glass transition, where hysteresis (and grip) is highest; compound
  Tg is −60 to 0 °C at 10 Hz, and a tenfold rise in loading frequency acts like a 7 to 8 °C drop (Michelin).
  No opened source gave grip against temperature in numbers for passenger tyres.
- EU wet-grip tests (Reg. 1222/2009) run at 5 to 35 °C for normal tyres and correct to 20 °C: grip depends on
  temperature enough that regulators normalise it.
- Ice gets more slippery as it nears 0 °C (VTI text). VTI's own figure reads the other way; treat the direction
  as uncertain.

## Mapping to our materials

`surface_kind_at`, `material_base_grip`, `surface_slide_ratio`, `surface_extra_rr`, and `wet_surface_factor` in `engine/core/src/bodies/living/surface.rs` read the
live `Ground` cell hit by each wheel's suspension ray (`ray_hit`, honoring edits and split-mu), map its material
to a dry factor on the car's grip, and apply speed-dependent wet/hydroplaning grip loss from core
`Bodies::rain_intensity` (reconciled via `max` with any explicit `drive_aux` wetness override) to both live ground
and explicit `surface_grip` overrides. When they change, keep these in mind:

- A factor multiplies the car's own `grip`, so the table above gives ratios, not absolutes: wet asphalt at
  0.2 mm and 90 km/h is about 0.75 of dry (0.60 / 0.80, Bosch).
- Speed and water depth belong in `wet_surface_factor` (`low_loss` + quadratic hydroplaning term around 278 cells/s ≈ 100 km/h).
- Elevated built structures (bridges and rooftops) resolve to paved/built materials (`CONCRETE` / `ASPHALT`).
