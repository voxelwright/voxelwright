# Live SF storefront capture

Use a local built SF folder and the expected **full SHA-256 of its release browser core**. Set `DIST`, `CORE` and a private output directory `OUT` outside the checkout. From the repository root, submit one run with a fresh name.

```sh
node engine/heavy.ts submit gpu --alone -- node engine/test/breach-approach.ts \
  --dist "$DIST" --core "$CORE" --out "$OUT" --name centre-01 --index 12 --offset=0
```

The default approach starts 187 cells from ground-floor shot 12 in `demolitionShots('shops')`. Choose index 0–4, 10–14, 20–24, 30–34 or 40–44. Use `--offset=-3` to move the whole approach three cells along negative world z. Other defaults are `--pitch=-0.035` radians, `--distance 187` and `--fire 20` cells of forward travel. Ten cells equal one metre. The local page runs at 13:00 with rain, street traffic and people off.

The runner holds sprint and forward, uses the rocket once while moving and switches to sprint and back after reaching two metres beyond the original far face. Allow eight seconds to enter and another five to get one metre outside. The command exits zero only for a confirmed round trip. Keep incomplete runs for diagnosis.

## Reading a run

Each run creates `$OUT/breach-approach/<name>/` and refuses to overwrite it.

- `setup.json` records the approach, SF release and verified core identity.
- `run.json` records solver feet, lateral drift, forward and displayed speeds in cells/s, grounded feet and hits. A row is one advancing mover reply, which can batch physics substeps. Times in ms are relative to the start of input on the page clock. Recorder strike `t` uses its own clock. The first `reverse` replies precede the key change. A null split means the runner never reversed.
- `before.json` and `after.json` hold identical world bounds around the intended line. Each base-32 digit stores material in the low four bits and whether the cell stops the body in bit four. Rows run along x, then y, then z. Use `lookup` in `breach-approach-report.ts` to read them.
- `report.json` gives the distance thresholds, both [breachBand](../../kits/test/motion/breach-path.md) results and any reasons the trip failed. A missing or off-target strike can leave no wall to score.

The band spans the first solid run near the target on the offset line at the rounded strike height, plus two cells each side for facade steps. Inspect the band if another wall or furniture is close. Each leg must cross previously solid torso material that is air in the later volume. Existing doorways and incomplete returns fail. Foot probes are separate from the torso verdict.

Check `entry` and `exit` even on a successful trip. Within a metre on each side of the wall, they show the lowest speed along the heading in the requested direction and the first samples below 4 and 1 m/s. Backing up reverses the sign of the motor speed. No samples gives a null passage. Hits include the other body's original low corner and cell count in `born` when seen. A contact at a slowdown is a lead to investigate.

The later sample is taken **after travel** and may include settlement. It cannot identify the exact obstruction at arrival, establish full body clearance or measure rendering performance. This command records no film.

Run the offline checks with `node --test engine/test/breach-approach.test.ts kits/test/motion/breach-path.test.ts`.
