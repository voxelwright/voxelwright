# Car assembler

The car assembler turns two faired meshes of one generated car into the game car (#960, #976, #1001). It is a list of nodes in [nodes.json](nodes.json) with one runner, [run.mjs](run.mjs). Each node is one program with its arguments, input files and output files, so one stage can be rerun or swapped while the rest stays. It runs on a workstation, outside the checks. Its outputs go to a folder you name, never into the repository.

## What it takes

| Flag | What it is |
| --- | --- |
| `--body` | The glassless faired mesh (.glb). Every stage measures this one. |
| `--glass` | The with-glass faired mesh of the same car (.glb). Only the glass is taken from it. |
| `--views` | The reference views folder (`front.png`, `left.png`, `rear.png`, `right.png`), on any flat or smoothly shaded backdrop. Only the `views` node reads it: it writes the same views with the backdrop made pure white into `<out>/work/views/`, and the wheel stages and the side-photo gate read those. |
| `--length-mm` | The car's length in mm. Every stage scales by it (`CAR_MM`). |
| `--out` | The output folder. |
| `--baseline` | Optional: a one-mesh copy of the car. The main gate's holes row then counts only the holes this copy does not have. |
| `--sheet-with-glass`, `--sheet-no-glass`, `--sheet-mesh-views` | Optional, all three or none: the sheet's views with glass, the same views with the glass removed, and the views the glassless mesh was made from. They turn on the `sheetglass` node and the glass gate's sheet-coverage row. |
| `--reduce` | Optional: `fast` (default) or `blender`. Which program the `reduce` node runs (see below). Changing it reruns the node and everything after it. |

The stages run in the Python venv described in the [car-assembler skill](../../../.agents/skills/car-assembler/SKILL.md) (open3d, SciPy, NumPy, Pillow, xatlas, pinned in [requirements.txt](requirements.txt)) and, for `pack` and `render`, in Blender 4.2 LTS. Pass `--python` and `--blender`, or set `VW_ASSEMBLE_PYTHON` and `VW_BLENDER`. Without them the runner uses `~/.village/engine/assemble/venv/bin/python` and `blender` on the PATH. The default `reduce` route also calls the Node that runs `run.mjs` (as `VW_NODE`) for meshoptimizer and MikkTSpace: run `npm --prefix engine ci` first. Blender is needed for `reduce` only with `--reduce blender`.

The [Car Factory](../../factory/README.md) runs it as one step of its car workflow, after the fairing step (`sourcePose` in `engine/sf/source-fair.mjs`). Its page lists these nodes with their times and logs.

## The command

```sh
node engine/sf/assemble/run.mjs --body <glassless.glb> --glass <with-glass.glb> --views <views dir> --length-mm <mm> --out <dir>
node engine/sf/assemble/run.mjs --list            # the nodes in order
```

`--from <node>` starts at a node, `--to <node>` stops after one, and `--only a,b` runs just those. A node whose outputs are all newer than its inputs, its program, the modules it uses and the run's arguments is skipped, so a second run with nothing changed does nothing. `--force` runs the chosen nodes anyway. A node that exits non-zero loses its outputs and stops the run. A gate that reports FAIL still exits 0, so the run goes on. Each node's log is `<out>/work/logs/<node>.log`. `<out>/times.json` keeps each node's last time in milliseconds, so a run split into groups still adds up.

## What it writes

| File | What it is |
| --- | --- |
| `<out>/car.glb` | The game car: nodes `outside` (paint, about 60K triangles, 2048 px colour and normal maps), `cabin` (8K, 1024 px) and one `pane_*` node for each window. |
| `<out>/car.json` | The manifest: length, nodes, panes, wheels (default and range), split, and seconds per stage. |
| `<out>/gate.json` | The main gate, read from the GLB: colour patches, bare cabin, holes, one pane per opening, pane gap, poke, overlap (no ray crosses two panes within 60 mm of each other), smoothness and bend (facet normals within 8 degrees p95 of each pane's best quadratic surface: a curled pane bends its reflection), left and right pane areas, texel size, deviation. |
| `<out>/wheelgate.json` | Wheel radius, centre, gap and sill against the reference side view, in arch radii. |
| `<out>/gates/panegate.json` | The glass gate: free lips, edge smoothness and folds, sheet coverage (with the sheet flags) and the reflection row. |
| `<out>/gates/photogate.json` | The lean of the windscreen and rear glass against the side photo, within 4 degrees. |
| `<out>/gates/crease.json` | How much of the packed car's crease turn the painted car keeps. |
| `<out>/work/` | Every intermediate file, the reflection pictures (`<out>/work/zebra/`) and the renders (`<out>/work/pics/car-*.png`). |

## The nodes

`views` (`views.py`) is first and is the one owner of the reference views' backdrop: the backdrop is what connects to the picture's border and stays within a tolerance of its own row's border colour, and it becomes pure white (`<out>/work/views/views.json` gives the colour and tolerance it found). `classify`, `wells`, `wellfix`, `skinfix`, `split` and `reduce` find the outside, cabin and wheel wells, then make the game-weight outside and cabin. `reduce` has two routes that write the same files. The default, `reduce_fast.py` (#1002), runs in one Python process with two short Node calls: it welds and splits the faired source, decimates each part with meshoptimizer, finishes the outside with open3d's quadric decimation and a least-squares fit to the high surface (borders locked), unwraps with xatlas, and transfers colour and normals by ray cast with the normals in MikkTSpace on the glTF's V-flipped UVs. About 27 s on a 5M-triangle source (Blender: 118 to 134 s). `--reduce blender` runs the old `reduce.py` (Smart UV and Cycles bakes in one Blender process). The settings and why are in the [mesh-reduction skill](../../../.agents/skills/mesh-reduction/SKILL.md). `split` stops the run, before `reduce` spends minutes on it, when the cabin is under 5% of the faces (`MIN_CABIN_SHARE` in `split.py`; every good glassless body measured 0.27 to 0.42, a body whose windows came back as closed painted surfaces 0.006): a glassless body must have open window holes, so the fix is to generate the glassless body again. The runner prints that line, and `<out>/work/split.json` carries `cabin_share`. `openings` (`panes.py`) exits non-zero with a plain message when it finds no opening, instead of writing an empty report that `glass` would crash on. It finds and names each window opening and saves each one's aperture (the cells whose rays along the opening normal pass the glassless skin), frame and rim loop in `<out>/work/openings/apertures.npz`. `glass` (`glasspanes.py`) finds each opening's glass on the with-glass mesh, seen from outside through that opening's own aperture only, so no pane reads glass, seats or dash through another opening. The aperture can be smaller than the glass (a quarter half closed by a panel in the glassless body), so the aperture's hits only name the glass sheet: the sheet is then read whole, from outside and past body hits under a roof lip or spoiler, as far as it continues without a depth step and stays nearer this opening's aperture than any other's. The pane's surface is fitted to that whole sheet; one fitted to part of a pane curls where it is carried past its data. Each pane is bounded by its own glass: a cell belongs to the opening whose glass seen through its aperture is nearest (not the sheet read on under a pillar, where neighbours would meet stacked), so neighbouring panes meet at the pillar between them instead of running under each other, and the open region reaches at most 40 mm past the measured glass, so a surface carried past the glass cannot flood over the cowl. `wheels` measures the wheels from the reference views (`wheelview.py`): each tyre is the circle whose lower arc has the strongest dark-inside, light-outside edge, with the hub allowed to sit nearer the floor than the outline radius (a loaded tyre). It needs no light hub badge; where a badge lies within 5% of that circle's centre and radius, the badge is taken as the axle. `pack` (Blender) writes `<out>/work/car-packed.glb`. `paintcolour` reads the paint colour, `paint` (`smoothshade.py`) bakes smooth paint normals, and `paintcheck` makes that the car. Then come the checks: `reflection` and `crease` on the paint, `gate` (after `gateclasses`), `render` (Blender), `manifest`, `wheelgate`, the optional `sheetglass`, `glassgate` and `photogate`.

`node engine/test/car-assembler.mjs` checks the list without running it, on any machine. It fails when a node's program or module is missing, when an input is made by no earlier node and is no workflow input, or when two nodes write the same file, and when any node but `views` reads the source views. When the assembler's Python is present it also runs `selftest.py`: a synthetic side view on a grey backdrop with badge-free black wheels, flattened at the floor and joined above by the wheel wells, must give two wheels a side within 1.5 px and 2%.

## Not built

- Sheets and generation calls: the nodes upstream of the two meshes.
- Before-and-after comparison pictures against an older car. The scratch run's crease row compared against an older car; this one compares against the packed car.
- The old opening finder still runs its full fit to find and name openings (about 12 s); only the names and rough places are used.
- The classifier does not yet take the measured glass as its boundary (the gate's poke row).
- Quarter-glass doming, the rear wiper mount, gloss-black trim, and lamps as separate parts.
- The wheel finder on real photographs with a dark contact shadow under the tyre: on one bench photo the shadow hides the front tyre's lower arc and the finder misplaces that wheel. Generated views and studio photos with a light floor work.
