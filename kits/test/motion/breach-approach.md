# SF storefront capture and replay

## Replay a saved approach

Point the CLI at one run directory. In both modes a confirmed round trip exits zero, even after a stall. With `--require-sprint` only a sprint exits zero. Failed checks and invalid inputs exit one.

```sh
node kits/test/motion/breach-approach.ts --replay "$OUT/breach-approach/centre-01" --require-sprint
```

Replay reads only `setup.json`, `run.json` (including the required `pageErrors` count), `before.json` and `after.json`. It checks the runner’s starting x and z and both complete 29 × 35 × 45 windows against the setup. Keep the four files from one capture together. The coordinates cannot distinguish repeated runs from the same start. Replay recomputes the verdict without reading or writing `report.json`. It needs no browser, build or GPU turn. Live options are rejected.

Both modes print the trip and sprint results, failure reasons, first movement gap if any, original torso layers removed, grounded replies and peak lateral drift. With a gap, pace and footing describe only the observed replies. A gap may hide a stop. Each slow leg shows the first observed in-zone reply below 4 m/s and any contacts recorded on that reply. These contacts can be incomplete and do not establish cause.

## Capture live

Use a local built SF folder and the expected **full SHA-256 of its release browser core**. Set `DIST`, `CORE` and a private output directory `OUT` outside the checkout. From the repository root, submit one run with a fresh name.

```sh
node engine/heavy.ts submit gpu --alone -- node kits/test/motion/breach-approach.ts \
  --dist "$DIST" --core "$CORE" --out "$OUT" --name centre-01 --index 12 --offset=0
```

The default approach starts 187 cells from ground-floor shot 12 in `demolitionShots('shops')`. Choose index 0–4, 10–14, 20–24, 30–34 or 40–44. Use `--offset=-3` to move the whole approach three cells along negative world z. Other defaults are `--pitch=-0.035` radians, `--distance 187` and `--fire 20` cells of forward travel. Ten cells equal one metre. The local page runs at 13:00 with rain, street traffic and people off.

For a dry comparison, repeat the capture under fresh names with `--pitch=-0.035 --distance 187 --fire 20 --require-sprint` on each run. Compare the light panel at `--index 41 --offset=-8` with the steel shop at `--index 12 --offset=0`. Use `--index 41 --offset=-9` to check sensitivity to a 10 cm shift. Launch timing and the sampled path can vary. No line guarantees a sprint.

The runner holds sprint and forward, uses the rocket once while moving and switches to sprint and back after reaching two metres beyond the original far face. Allow eight seconds to enter and another five to get one metre outside. A confirmed trip requires at least 6 m/s forward on the last solver reply before firing. That reply must match the substep counter at input and be at most 100 ms old.

Live capture records both verdicts. A sprint requires a valid trip and at least 4 m/s in the requested direction at every sampled point in both crossing zones. Keep incomplete runs for diagnosis.

## Reading a run

Each run creates `$OUT/breach-approach/<name>/` and refuses to overwrite it.

- `setup.json` records the approach, SF release and verified core identity.
- `run.json` records solver feet, lateral drift, forward and displayed speeds in cells/s, grounded feet and hits. A row is one advancing mover reply, which can batch physics substeps. Times in ms are relative to the start of input on the page clock. Recorder strike `t` uses its own clock. The first `reverse` replies precede the key change. A null split means the runner never reversed.
- `before.json` and `after.json` hold identical world bounds around the intended line. Each base-32 digit stores material in the low four bits and whether the cell stops the body in bit four. Rows run along x, then y, then z. Use `lookup` in `breach-approach-report.ts` to read them.
- `report.json` gives the distance thresholds, both [breachBand](./breach-path.md) results and any reasons the trip failed. A missing or off-target strike can leave no wall to score.

Each `at` comes from the runner’s world centre in `MOVES`, lowered by the spawning figure’s `comY` plus 3.1 cells of leg height. It must agree with the upright page feet after the reply. A traversal, mismatched position or missing or duplicate runner record leaves a gap. Speed and grounded feet come from the same runner’s `LIVE` record.

On a gap, the CLI and `report.json` show `firstGap`. Its zero-based `index` locates the first break in `run.steps`. An observed reply gives `tickBefore`, input-relative `ms` and a reason. For a skipped tick, compare `expectedTick` with the next recorded `tickBefore`. A tick gap takes precedence over rejected feet on the same reply. Look in `run.steps[index].rejected` for those details. An absent row or a gap at the end has no reply time.

Rejected feet can include the traversal name in `climbing`, `page` and `solver` coordinates in cells, and their 3D separation in `distanceCm`. The solver estimate assumes an upright runner. Tilt alone can change the separation. A mismatch alone cannot identify a move.

The pace probe counts completed 120 Hz substeps. Each `tickBefore` must match the preceding row’s counter plus its `substeps`, from `startTick` through `endTick`. The counter at input is `fireTick`. A desktop SF reply can batch up to 12 steps. Its `simSeconds` may differ by a fractional step carried between replies. Travel is bounded by 85 cells/s over the completed substeps plus 0.125 cell for coordinate rounding. Page delivery delays add no travel allowance. A gap invalidates the crossing. Older captures without counters can still show slowdowns but cannot confirm a trip.

The band spans the first solid run near the target on the offset line at the rounded strike height, plus two cells each side for facade steps. Inspect the band if another wall or furniture is close. Each leg must cross previously solid torso material that is air in the later volume. Existing doorways and incomplete returns fail. Foot probes are separate from the torso verdict.

## Reading entry and exit

The zone includes the wall and one metre on either side, including both endpoints. Each leg's first and last solver replies must span that zone (`coversZone`) for a sprint. No in-zone samples gives a null passage. The motor reports speed along the runner's heading. Use its sign directly on entry and negate it on exit, regardless of world x direction. Negative `minMps` means motion against the requested direction. Raw replies retain their original signs.

- `firstBelowRun` and `firstBelowWalk` are the first in-zone replies below 4 and 1 m/s respectively. `belowWalkMs` totals the completed substeps of all in-zone replies below 1 m/s, including reversals.
- `recoveryMs` measures from the end of the first reply below 4 m/s in the zone to the first later reply at or above 4 m/s on that leg, even beyond the zone. It stays null if there was no drop or no observed recovery before the leg ended.
- `peakLateralM` is the largest absolute z departure in the zone from the runner's actual starting z in `run.json`. `groundedSamples` counts grounded replies out of `samples` in that zone.

Both durations use the 120 Hz solver clock and are null for discontinuous evidence. Each batch is scored at its endpoint. A reply can hide a shorter dip or straddle a boundary. Page delays add no time. Hits include the other body's original low corner and cell count in `born` when seen. A contact at a slowdown is a lead to investigate.

The later sample is taken **after travel** and may include settlement. It cannot identify the exact obstruction at arrival, establish full body clearance or measure rendering performance. This command records no film.

Run the offline checks with `node --test kits/test/motion/breach-approach.test.ts kits/test/motion/breach-path.test.ts`.
