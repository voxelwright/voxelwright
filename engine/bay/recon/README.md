# Street reconstruction

Rebuilds real buildings as 10 cm cells from open survey data and street photographs (#1867). The first block was on Valencia Street. Nothing here feeds a city release yet.

Photographs, lidar and results live under `~/.village/engine/bay/recon-1867/<area>` (set `VW_RECON` to choose another area). They are private: never in git, on GitHub or on a public page.

| File | What it does |
| --- | --- |
| `world.py` | The shared frames: world metres, cells, the camera convention, panorama sampling. Read this first. |
| `photos.py` | Fetches every full-size panorama Mapillary has in a box, and the metadata of every image. Needs the private Mapillary token. |
| `lidar_points.py` | Fetches every USGS 3DEP return over a box at full density. |
| `skyline.py` | Gives a panorama a first pose by matching its skyline to the lidar's. |
| `fronts.py` | Finds each building's wall lines, bays, round corners and roofline in the lidar. |
| `unroll.py` | Lays one front flat, 2 cm a pixel, once for each of its twelve best panoramas, and settles those cameras against each other. |
| `detect.py` | Runs on a GPU, alone: boxes for openings and signs (OWLv2), and what each pixel is (UperNet), so that trees and people are not read as wall. |
| `parse.py` | Turns the boxes of many views into openings, casings, bars, ledges, ornament, signs and colours, and writes the frontage `build.py` reads. |
| `groundfloor.py` | Reads the ground floor apart from the floors above: doors and how far back they stand, display windows and the wall under them, gates, and what stands in front. |
| `build.py` | Turns a parsed frontage (wall lines, windows, trim, colours, in metres) into cells. Its docstring is the contract between the steps that find things and the one that builds them. |
| `cameras.py` | Solves 136 panoramas together, fits them to surveyed surfaces and registers perspective images with the panoramas fixed. |
| `check_cameras.py` | Triangulates reserved features again from each set of poses and measures the errors in pixels and centimetres. |
| `photograph.mjs` | Takes the game's picture from a real photograph's camera, with optional cells laid first. |
| `beside.py` | Puts the game beside a photograph from that photograph's own camera, and measures how well the edges agree. |
| `colab_draw.py` | Takes those pictures on a Colab GPU instead of this PC's, with one command. `colab_draw.mjs` is its half on that machine. |
| `check_photograph.mjs` | Proves that picture lines up: single cells must land within 1.5 px, and a one-cell camera shift must fail. |
| `check_parsed.py` | Refuses a parsed front that cannot be true: no door, a door in the air, an edge moved away from where the photographs put it. Add a rule here for each fault someone finds by eye. |
| `block.py` | Turns every front of an area into a whole building with nothing typed in: finds its lot, reads its roof and storeys, and merges what the photographs said. |
| `solid.py` | Closes one front into a building: floors, roof, side walls, a frame that holds it up. |
| `pack.mjs` | Installs those buildings in a private city build. |
| `check_parsed.py` | Refuses a parsed front that cannot be true: no door, a door in the air or read twice, glass down to the pavement, a window laid over an entry, an edge moved away from where the photographs put it. Warns when there are more addresses than doors. Add a rule here for each fault someone finds by eye. |
| `placements.py` | Finds where advertising hangs, measures each face from solved photographs and keeps its ID between rebuilds. Its docstring lists the steps. |
| `learn/signs.py` | Hangs the shops' own names: the printed face of every sign, measured on its wall ([Shop names](#shop-names)). |
| `learn/blades.py` | Signs that stand square to the wall: proposes them from the sheets, and builds those the private review names as boards of cells with a face a side. A side no photograph shows says what the other does and is listed as `guessed`. |
| `learn/check_names.py` | Refuses a packed street where a sign has neither a face nor a reason, or a face that is off its board or unlike its photograph. |
| `learn/check_panes.py` | Counts shop panes kept, merged, split, lost or cut down, and bars broken, against the hand-made labels, step by step (`check_panes.py LABELS NAME=CELLS ...`; `--out` draws them). Reports; fails only with `--most`. |
| `cells.py` | Packs whole-number cells into the engine's `rows` edit, and reports any cell a table lost. |

Make the Python environment once, then run the tests:

```sh
uv venv -p 3.13 ~/.village/engine/bay/recon-1867/venv
uv pip install -p ~/.village/engine/bay/recon-1867/venv numpy scipy pillow "laspy[lazrs]" pyproj shapely opencv-python-headless tifffile
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_cells.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_build.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_beside.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_fronts.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_check_parsed.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_parse.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_solid.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_block.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_groundfloor.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_placements.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_real.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_check_ground.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_wallfoot.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_leaks.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_shapes.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_answer_cells.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_check_drawn.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_patchwork.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_displays.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_things.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_metal.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_signs.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_blades.py
cargo test --release --manifest-path engine/sf/landmark-baker/Cargo.toml --bin recon
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_train.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/learn/test_check_panes.py
```

## The route

1. **Cameras.** Put every photograph in the lidar's frame. Nothing else is worth doing at the published poses.
2. **Fronts.** Wall lines, bays, turrets and rooflines from lidar returns, not from the footprint.
3. **Parse.** Unroll each front from the sharpest views and find what is on it: windows, doors, trim, signs, awnings, and what hides it.
4. **Build.** `build.py` lays cells from that description, in the game's own materials. A photograph's pixels are evidence for a colour or an edge. They are never copied into cells: that brings in shadows, trees and noise.

Each part says whether it was seen, repeated from a seen one, or guessed.

## The learned route

The goal is a trained model that turns the photographs and the lidar of a building into its 10 cm cells (owner, December 16, 2026). `parse.py` and `groundfloor.py` are baseline 0. Their rules are frozen once the Valencia block is scored, and a model replaces them only by beating that score on the same views and on neighbourhoods neither has seen.

`learn/sheets.py` is the contract between whatever makes training data, whatever is trained and whatever builds the answer: one wall laid flat, several photographs of it in, and for each cell out what it is, how far it stands out and its own colour. It checks files and compares an answer with a known one. Read `mean found` first: two careful readers score .82 on one wall and .73 on another, and a blank wall .05 to .13. Those readers agree on only a third of the cells that stand off the wall (`relief within a cell`; .33 to .42 with a cell of slack, 14 to 18 cm apart in the middle), so labels are a poor judge of depth.

`learn/real.py` cuts such sheets from photographs with or without labels, with the cameras `unroll.py` settled. `learn/parsed_answer.py` lays what the hand-written reader says into the same cells, and `learn/rows.py` draws the photographs, the label and each answer under one another.

**Slipped views** (`real.py slip`, `real.mend`, December 17, 2026). A view whose camera or settling is off puts the same window elsewhere along the wall (clement E01-1: three of six views about 2.2 m off; divis E02-0 and E02-1: one view about 1 m). `slip(sheet)` compares every pair of views by the correlation of their edges over what both read (searched 4 m along the wall and 1.2 m up, at 2 pixels a cell), sums the evidence over the other views and puts each view where the largest group of views says the wall is. It uses no labels. Facades repeat, so each view carries `margin` (the win over the best place more than 2 cells away from it, in z) and `friends` (views that back its place); a view is `sure` only at a gain of 8 over staying and a margin of 5. With two groups of one size the survey's relief (about 3% of the cells, so often silent) decides, else nothing is moved; when no group holds a third of the views nothing is said. `mend` runs inside `real.py cut` only with `--mend`, because some of its moves are false alarms: a sure view backed by 3 views is moved by the plain shift, one that nothing confirms is left out, one it is not sure of stays; a sheet keeps 3 views. The cutter refuses a view in `$VW_RECON/reserved.json`. Measured on the 70 labelled sheets (labels4 to 6, labels5 over labels4) and the 27 unlabelled walls of the second training round: of 870 views, 97 lie more than 2 cells off, 16 of them sure. Only 10 of the 48 sheets of the block (E04-1, E09-1, E10-1, E15-0, W01-1, W02-0, W03-2, W04-1, W07-0, W08-2) change. What it does not do: it sees clement E01-1 as a split of 3 against 3 but cannot tell which side is right (the survey is too sparse), and it sees the divis view about 1 m off but not sure (the next bay matches as well). A view that is mostly tree or reads a sliver of the wall gives a shift that means nothing (found by opening the ten largest beside a good view), so some moves are false alarms.

For a new block, set `VW_RECON` to its own area. Put the original panoramas in `$VW_RECON/orig/`, their metadata in `$VW_RECON/images.json` and the full survey in `$VW_RECON/lidar/wide.npz`. From this directory, with the reconstruction environment active, run the following for a front. Repeat the last two commands for each front and its non-slab masses.

```sh
python placements.py solve
python fronts.py "$street" "$from" "$to" --survey "$tile"
python unroll.py E01 --views 6 --across-days
python learn/real.py cut "$out" E01-0 --unlabelled
```

`--across-days` reserves the second view for a different UTC date when available. The cut drops views that see too little of this wall. In the remaining order, `.views` lists image IDs and `.drives.json` gives each ID, sequence and capture time in milliseconds. Use `sheets.load` and `wrong(sheet, answer=False)` on the compressed inputs. Keep each street in a separate directory since front IDs repeat.

The first two additional blocks yielded 76 unlabelled walls from 44 fronts. For a conservative training subset, we checked the final strips for at least 20 matched patches and a median displacement of at most one cell on the worse axis. We repeated that check across dates where there were enough matches, then excluded visible failures such as scaffolding and a projecting window flattened into the wall. That left 40 walls on 32 fronts, 22 walls with a separate cross-date check. A short strip may have too little room for patches. Agreement on a whole front can hide a large error on one window.

**What limits it first: the training data, not the size of the backbone** (`learn/probe.py`, December 16, 2026). One small head over frozen DINOv2 ViT-B features (`facebook/dinov2-with-registers-base`, code and weights Apache-2.0 by its repository's README, no gate), 800 steps whatever it was trained on, scored on the 11 labelled Valencia walls. A front is never scored by a head that trained on it, except in the row that says so.

| Trained on | `mean found`, mean of 11 walls; a second seed in brackets, where there is one |
| --- | --- |
| nothing, a blank wall | .09 |
| the hand-written reader, for comparison | .36 |
| 122 of the 606 CMP facades, kinds only | .35 |
| 10, 20 and 41 synthetic sheets | .44, .48, .52 (.52) |
| 41 synthetic sheets, without the backbone | .30 |
| 41 synthetic sheets, with the small DINOv2 (a quarter of the weights) | .49 (.51) |
| 41 synthetic sheets and 61 CMP facades, by turns | .55, one seed |
| three real fronts | .50 (.49) |
| 41 synthetic sheets and three real fronts | .59 (.58) |
| one half of the same buildings, scored on the other half | .59 |

The same head reaches 1.0 on a wall it is trained on alone. Trained on three fronts it knows those at .83 to .96 and the fourth at .50. Trained on synthetic sheets it reads unseen synthetic ones at .84 and real ones at .52. So what is missing is variety that looks real. Features do matter: without them the score falls by .22, but a backbone a quarter the size loses only .01 to .03. Nothing stronger or finer was tried, nor longer training.

`learn/synth.py` makes the synthetic sheets: streets that never stood, drawn in Blender, with exact answers. `front.py` holds the parts and the sampling rule, `styles.py` the seven styles and their shares, `ornament.py` columns, pediments, brackets, friezes, sunbursts, cornices and parapets. The 41 sheets in the table come from its first version. The second (December 16, 2026) adds that ornament, two plain styles, dark entries and open gates, shop goods, letters on glass, folding gates, flags and bunting that are drawn but never answered, panes that mirror more sky, a pale and smooth sky, weathering, and stitching with steps and coloured edges. Two answers changed to agree with how real fronts are labelled: bars closer than two cells are one sheet of `metalwork`, and a framed or carved panel is `trim` all over. So sheets of the two versions should not be mixed. 164 sheets are drawn with it. Of their building cells .13 are `trim` and .56 `wall`, against .22 and .40 on 21 labelled real fronts, so they are still too bare. What the second is worth to a model is not measured yet.

The hand-written reader never answers `sign` or `not the building`, which costs it. On wall, trim, glass, frame and door alone it averages .62 and the synthetic arm .69; the reader is better at doors.

Not learned from anything so far: depth (`relief within a cell` .14 to .17, against .33 between two careful readers), flat clean colour, straight edges. The original probe kept nearly every return within 2.2 m. On its 11 labelled walls, 54.4% of known depths were within 15 cm of lidar, versus 52.0% for a flat wall (12,652 cells with a return less than 1.5 m off the line).

The new cut keeps building returns (class 6). This survey groups walls, trees and wires together in class 1, so it also keeps class 1 returns supported by a vertical surface (`fronts.sheet`). Class filtering alone gives 56.2% versus 53.6%. With vertical support the same labels score 84.4% versus 86.4% on 5,757 cells. Only 782 of those are more than 15 cm off the line. The filter favours flat surfaces and still cannot judge depth independently.

`agree` forgives a line one cell off, so it does not see what a person sees first. `tidy` in `sheets.py` measures that without knowing the truth: the outline of the glass turns 1.4 times as often as plain panes need in the labels and in the hand-written reader's answers, 4.3 to 5.3 times in every trained answer; and the trained answers say `not the building` of 20 to 60 m² in the middle of these walls, the labels of 1.6.

**Whole shapes instead of cells** (`learn/shapes.py`, December 16, 2026). A label is drawn as shapes and a net answers cell by cell, so in the game its walls look torn. `shapes.py` says the net's answer again the way a label is drawn: one ground, then rectangles over or under what is there, each with one kind, depth and colour, as long as a rectangle saves more wrong cells than it costs. It knows nothing about buildings. Its prices were set on ten made-up walls, except `same`, how near two colours are one paint, which was chosen on 24 labelled walls without E01 and W08. Those 24 are also among the 30 scored below, and how much lightness comes from the net was compared on all of them, so the colour figures are not a clean test. `tidy` with a colour counts `speckle`, the share of same-kind neighbours whose colours can be told apart (.26 to .57 on every trained answer, at most .141 on a label), `parts` counts panes missed, dividers joined over, signs and doors lost and false parts, and `drawn` compares the lines a person sees.

On 30 labelled walls, each read by a net that never saw its front: corners 4.3 to 1.7, speckle .42 to .05, false parts 933 to 391, `mean found` .601 to .605. Nine walls fell by more than .02 and ten rose by more; the worst, .14, is one sign of four cells. It cannot bring back what the net never said, and it drops small things: 239 of 998 panes were missed before it and 273 after, 340 and 342 had run together, 33 and 44 of 100 signs were lost, 51 and 56 of 104 doors and openings.

**How many shapes a front needs.** Perfect labels of 22 fronts (1,255 panes, 106 signs, 128 doors and openings) said again with at most 50, 100, 200 and 400 rectangles a front: half the fronts need fewer than 150 and only W08 fills 400; panes run together 508, 401, 279, 23; signs lost 73, 43, 13, 2; doors and openings lost 69, 54, 35, 11. The cover is greedy, so a better one may need fewer. At a price of 9 with no limit, 220 run together and 34 signs are lost, so the price should fall as the net gets better. On today's answers a lower one gains nothing.

**Colour is measured, not guessed** (`learn/measured.py`). The net answers grey: on the same 30 walls it keeps the hue of 24 of 135 strongly coloured shapes, and of none of 27 on W08. `measured.py` reads a shape's colour from the middle of its pixels in every view, with each view's light solved out. On the labels' own shapes that keeps 82 of 135. On the net's shapes, with lightness mostly from the net, it keeps 62, which are 78% of the strongly coloured cells, but only 3 of W08's 27. Photographs do not know how light a paint is (a cornice in its own shadow reads black), so lightness still comes mostly from the net. It brings hue back, not a closer colour: the middle error against the labels is .110 in OKLab and was .107. What it gets wrong: a wall behind a tree turns green, what is left of the light's own colour tints a whole front, and a wall near grey can be split into two tints. The game's palette can push such a paint further (one of E01's landed .028 away, on lavender). Letting lightness count half when paints are merged came after the 30-wall figures. On 11 walls it changed them little: middle error .109 to .105, hue kept 19 to 18 of 74.

**Two shades the photographs cannot tell apart are one paint** (`measured.CLOSE`, `shapes.alike`, December 16, 2026). Most of a
shade's lightness comes from the net, so one wall can end in two: E12's brown came back at lightness .59 and .72 where its
photographs say .71 to .78 for every piece. Two wall paints are joined when the photographs' own colours are within .025 and their
views agree to .15. On the 30 labelled walls this changes two, joins 131 cells that are one paint in the label and none that
are two. It has a cost: on E16, where the net was also too light, the joined paint is .084 from the label and was .050, which
lifts the middle error of the 30 from .058 to .067. Trim is left alone, where the rule was wrong.

**Hide what stands in front** (`learn/measured.py`, `sheets.patchiness`, December 16, 2026, on the same 30 walls, `look(..., hide)`). `hide` takes, for each view of a sheet, the pixels the repository's UperNet masks (`more_masks.exclude`, the same weights, on CPU) call tree, person, car, pole or wire, run on the sheet's own unrolled picture. A shape nobody sees clear of them takes the commonest colour of its kind. `repaint` now lifts the chroma of what was measured by `CHROMA` = 1.3: a photograph's haze pulls every paint towards grey (60% of the strongly coloured shapes it lost had chroma under .04). `patchiness` (beside `tidy`) counts the paints that cover 95% of a wall's wall and trim per 100 m², colours within .03 in OKLab (lightness half) being one. Middle error against the labels by area (OKLab, wall and trim together), hue kept of 135, paints a wall against the label's, walls over twice the label's:

| set | wall+trim | wall | trim | hue | patchiness | walls over 2x |
|---|---|---|---|---|---|---|
| net | .060 | .055 | .072 | 24 | 3.2x | 25/30 |
| shapes, measured (s8 on disk) | .065 | .062 | .078 | 62 | 1.42x | 7/30 |
| same colours again, no mask | .064 | .058 | .081 | 63 | 1.06x | 2/30 |
| + masks | .060 | .054 | .075 | 57 | .95x | 0/30 |
| + chroma 1.3 (kept) | .063 | .058 | .077 | 68 | .95x | 0/30 |
| + chroma 1.6 | .073 | .064 | .080 | 77 | .96x | 0/30 |
| + one paint a kind (best price of a grid, chosen on other fronts) | .070 | .061 | .075 | 58 | .63x | 0/30 |
| same, with the gain taken from this front's own labels (the ceiling of the light step) | .067 | .059 | .072 | 79 | .94x | 0/30 |

Not met: trim stays at .077 and hues at 68 of 135 (target .06 and 100). Even with the true cast of each front the measured colours keep 79, so the light is not what is missing: most of the loss is shapes whose pixels are grey where the label is saturated (W08, W02, W03, W01 carry 62 of the 68 lost, measured before the masks). One paint a kind fitted on other fronts always chose the cheapest price on the grid and still cost accuracy (a front's paints do differ), so it was taken out again. The mask misses what is large and low in the picture: a delivery truck on E02 and E03 is painted onto the wall in red, and chroma 1.3 makes it worse. `CHROMA` was chosen on all 30 walls, not on other fronts; the two values compared are 1.3 and 1.6, and 1.3 was kept for its error. Marigold's albedo exists for E01 and W03 only; on E01's wall it was 7.0 CIE76 off against 14.5 for a white balance and 36.6 for the photograph, but E01 is grey, so it cannot tell removing a cast from desaturating (see the experiment's private hand-off notes).

**Colour of the light** (`learn/measured.py`, December 17, 2026). Matching all three channels to the net made the
largest piece of pale trim on a green front pink. Its chroma was .005–.011 in ten photographs, .033 after matching
and .043 after the chroma lift. On 21 fronts the error in that gain, applied to a middle grey, ran against the
front's mean labelled colour (correlations −.68 and −.85 on the two OKLab colour axes). Sharing a camera gain
across fronts kept only 60 of 135 hues. The same photograph can see one wall in sun and another in shade.

`balance` gives each measured shape one vote. In each view with at least 20 readable shapes it takes the 95th
percentile of each channel as a white point, allowing different shapes to supply the three channels. It aligns
these estimates using the median offset between the view and the shared solution. The median over views supplies
the colour correction. The net still gives the exposure and supplies all three gains if no view qualifies.
A shape seen in at least three such views keeps the mean of its near-neutral readings when they are a majority
(chroma divided by lightness at most .02). This protects it from both merging and the chroma lift. A front with
no pale paint can still give a poor white point.

Same 30 walls, masks and shapes as above, with each front held out of its net's training. The new gain uses no
labels. Each known non-glass paint shape of at least four cells counts once. A hue is kept within 30 degrees with
chroma over .04 where the label exceeds .08. A false tint crosses .02 chroma from a label at or below .02.
Error is the mean distance in the OKLab a,b plane over all scored shapes.

| Gain | Hues kept of 135 | False tints of 1,128 | Of 451 neutral trim shapes | Error |
| --- | ---: | ---: | ---: | ---: |
| Net (previous street build) | 65 | 699 | 317 | .0333 |
| Halfway to other fronts (earlier experiment) | 68 | 653 | 282 | .0295 |
| Bright end of each view and neutral votes | 77 | 455 | 145 | .0287 |

The largest rise in mean error on any front was .004 against the previous street build and .018 against the
earlier experiment. The pale trim fell to .005 chroma. The largest single error is still .239, a small turquoise
trim shape painted pink.

`learn/check_patchwork.py BEFORE.npz AFTER.npz` compares pairs of labelled shapes of one kind on one front, each front counting once.
Give one array a front, its walls' `samples(label, answer)` stacked. With the paints above, 40.1% of pairs labelled within .01 in a,b are
stored over .02 apart, and 29.3% of pairs labelled over .06 apart within .02. It passes when the first falls by a quarter and the second
rises by at most two points.

Joining only what the photographs cannot tell apart was tried on December 17, 2026 and is not in the code. The views of one shape agree far better
than two shapes of one paint do (.005 against .014), so their spread is not the error. Repeated parts of a wall gave a truer one without
labels, falling with views and size. Joining within one such error, and lifting a colour only as surely as it was read, kept 79 hues with 383 false tints
and 33.6% split, short of the 350 and 30% set beforehand. Beside the photographs it differed little from the stored paints.

**What the next round must reach**, set before it was trained: on fronts it did not train on, `mean found` .68 over the 11 walls, corners 2.0, holes 5 m²; on unseen synthetic fronts `relief within a cell` .6; and in the game, beside the photographs, an agent that built none of it prefers it to the hand-written reader on most fronts. Two new labelled fronts are kept apart and scored once at the end of the round. These scores only choose between readers. What counts as progress is the street in the game.

**Is flattening the limit?** Not settled. The gap between made-up and real walls shows a problem, not that this design is enough: a sheet holds one depth a cell, so a canopy, a hanging sign or the side of an entry cannot be in it. A multi-view route runs beside it (owner, December 16, 2026) on E01, W03, W05, W08 and E12. `$VW_RECON/reserved.json` lists the photographs neither may read and the cameras both are judged from. Only those under `deciding` are scored: `learn/leaks.py` reads the labels, their notes and their scripts, and three of the first fourteen cameras had been looked at while a label was made. The lower shop of E01 is `unknown` in its label, so what is missing there says nothing about the form. An agent that builds neither froze a list of 80 things that make these five buildings themselves, then scored the hand-written reader's block in the game: 41% of the points. Whole shape and bays 100%, windows 50%, displays 41%, doors 33%, material and colour 25%, cornices 15%, entries 8%, and nothing for fire escapes, signs, awnings and ornament. **The street counts as visibly better at 65%, with no kind left at zero**, set before either route had a result. The careful labels of E01, W03 and W08 put into the game through the same cells are the control: what they cannot show, no better reader of sheets can.

**What changes to the training are worth: more labelled streets help, training the top of the backbone probably does, the rest shows nothing but depth** (`learn/train.py`, December 16, 2026). Scored on the 11 walls under the round-2 labels; made-up fronts of seeds 2016 to 2020 were kept out of every run, so depth is judged where it is known. Two numbers are two seeds; an idea that showed nothing got one. A difference under .03 is noise. `holes` counts only cells whose truth the label knows.

| Run | `mean found` | corners | holes, m² | depth, unseen made-up |
| --- | --- | --- | --- | --- |
| what the round asks | .68 | 2.0 | 5 | .60 |
| the hand-written reader | .37 | | | |
| control: 31 made-up sheets and three real fronts, 800 steps | .60, .59 | 4.2, 4.6 | 5.5, 4.7 | .54, .52 |
| changed light, blur, shade, real trees and cars pasted in, views dropped | .60 | 4.4 | 4.0 | .58 |
| three times the steps | .56 | 4.5 | 6.8 | .53 |
| teaching itself on 69 unlabelled walls of three streets | .57 | 5.1 | 4.1 | .55 |
| a loss on outlines | .61 | 4.2 | 6.6 | .54 |
| kinds told at twice the cell, then averaged | .58 | 4.4 | 4.5 | .54 |
| each cell looks along its row and column | .61 | 5.1 | 4.8 | .53 |
| answered in rounds, surest cells first | .58 | 6.0 | 3.9 | .53 |
| two nets and the mirror image, averaged | .60 | 4.4 | 3.5 | .55 |
| **22 to 28 labelled walls of three streets** instead of 5 to 9 of one | **.66, .64** | 4.1, 4.1 | 3.7, 6.2 | .55, .50 |

The last row also had the round-2 labels and lidar to train on, the others the first ones. With those and the 21 Valencia walls only, one seed gave .62; how much of the gain is the ten walls of two other streets is not settled.

Costly ideas were tried on made-up sheets alone, where one net serves all fronts:

| Run, made-up sheets only | `mean found` | corners, real | corners, unseen made-up | depth, unseen made-up |
| --- | --- | --- | --- | --- |
| control | .55, .54 | 4.0, 4.3 | 5.7, 4.8 | .58, .60 |
| views compared at 24 depths | .55, .54 | 3.7, 4.4 | 6.1, 5.5 | .64, .65 |
| the same, and each view moved to the depth found before they are joined | .55, .53 | 4.6, 5.2 | 6.2, 5.2 | .65, .59 |
| control with six views, no mirror images | .51, .53 | 4.5, 4.7 | 4.9, 5.1 | .57, .49 |
| the same, and the backbone at twice the size | .53, .53 | 3.8, 4.3 | 5.4, 6.4 | .54, .49 |
| the last four blocks of the backbone trained too, at a fiftieth of the rate (one seed) | **.59** | 4.2 | 6.6 | **.66** |

Training the last blocks also took unseen made-up walls from .82 and .83 to .88, and known `holes` from 19.5 and 16.1 m² to 9.6. It reads real walls as well as the control that had real fronts to learn from. It takes ten minutes a net on an L4 instead of three, and needs a second seed and a run with the labelled walls.

Not run: counting rare kinds less, withholding the survey's relief, and comparing views at depths with labelled walls.

**Does it carry to another street?** Over all 21 labelled Valencia walls the last run scores .63 (both seeds). With all ten walls of Jones Street and 8th Avenue left out it reads those at .56 and .59. Neighbouring fronts were left out together, because their party walls show one another.

**Straight edges were not learned.** Nothing tried brought corners under 3.7. It is not the gap between made-up and real: corners are as bad on unseen made-up walls. It is not chance either, since averaging nets changes nothing. The net misses one-cell bars, so panes run together: the truth of the ten unseen made-up walls has 415 panes, the answers 150 to 230. Even on walls it trained on, only half of the sash cells are in the right cell (.49, and .63 after three times the steps), while `found`, which forgives one cell, says .90 to .96. An answer given cell by cell has nothing that makes a line whole. The next thing to try is an answer made of shapes (a pane, a bar, a door as a box the net places), drawn into cells afterwards.

**Round 2: window bars come back when their chance is added up, not when training changes** (December 16, 2026). Scored after `shapes.py`, over the 21 labelled Valencia walls with the newest labels. Nobody trained on the front read or on one beside it. Two numbers are two seeds; the new rows are one seed, so only large differences count. `panes joined` and `missed` are of 727, `doors lost` (doors and openings) of 82. The ground floor is the lowest four metres of a front.

| Run | `mean found` | upper floors | ground floor | `drawn` | corners | panes joined | panes missed | doors lost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| round 1 | .63, .63 | .63, .63 | .56, .56 | .72, .72 | 1.8, 1.8 | 248, 263 | 189, 184 | 48, 46 |
| `tune`: last four blocks trained, second made-up sheets | .62 | .67 | .52 | .72 | 1.8 | 252 | 187 | 42 |
| the same, the shapes step given the chance of every kind | .61 | .68 | .51 | .70 | 1.6 | 313 | 191 | 46 |
| `tune+near`: the loss forgives a shift of one cell | .61 | .67 | .50 | .72 | 1.7 | 240 | 187 | 44 |
| **`tune`, then `bars`** | .63 | .68 | .52 | .73 | 1.6 | **152** | 227 | 43 |
| `tune` and `tune+near` averaged, then `bars` | .63 | .68 | .52 | .73 | 1.6 | 162 | 216 | 44 |

Before the shapes step `tune` gives .64, corners 5.1, `speckle` .33 (round 1: .62 and .63, 4.4 and 4.5, .42), and .83 on ten unseen made-up walls.

`bars` needs no training. A crossbar that may lie in any of three rows has a third of the chance in each, so glass wins all three and the bar is gone. Added up across the line it is the likeliest thing there, and is drawn once. Its threshold was read on made-up walls (panes joined 190 to 87 of 428) and then used on real ones once. `near` was meant to teach the net the same, and does on a toy; on walls it is noise.

What a person points at in the pictures: bars run on over the casing, or through the posts between three windows; a few stand where there is none; some windows still have no crossbar; fire escapes are slabs; shop doors are heaps; goods behind glass read as signs. Nothing here helped the ground floor, which is slightly worse than in round 1.

Not a clean test of `tune`: a T4 ran at a third of its clock, so all folds shared one start (600 steps on made-up sheets and the ten walls of two other streets, `--always`) and had 240 steps more with 12 to 15 labelled Valencia walls. Round 1 had 800 steps and more labelled walls. Not run: a second seed, the newest labelled walls, views compared at depths with labelled walls, bars at twice the cell.

**Most of the `holes` are not holes.** Of the control's 51 m², 5.5 lie where the label knows the cell. The rest is the neighbour's house seen through the strip of a party wall, where `not the building` is a fair answer, or lies behind trees.

More steps make unseen made-up walls better (.78 to .85) and real ones worse: the few labelled fronts are learned by heart. Expect the right number of steps to grow with the labels.

```sh
train.py features STORE --made FOLDER --real FOLDER --occluders FOLDER      # on a GPU; about 80,000 patches a second on an L4
train.py run STORE OUT base:0 base:1 --together E01,E02,E03 W01,W02,W03      # every front read by a net that never saw it
train.py table OUT
train.py features STORE --made FOLDER --real FOLDER --pictures               # enough for `tune`
train.py run STORE OUT tune:0 --always eighth-E09,jones-E01 --steps 600 240 --together ...     # folds share one start
train.py bars $OUT/tune-0.npz BARS.npz                                        # then shapes.py
train.py final STORE OUT base                                                # trained on every front, for walls nobody has read
train.py read $OUT/final-base.pt STORE FOLDER ANSWERS.npz                     # rows.py draws them beside the photographs
```

`train.py` without a command lists them all, and `IDEAS` in it says what each change does. `real.py blank FOLDER` cuts sheets of walls without a label, for `teach`.

**On Colab or on this PC.** The commands are the same. On Colab, torch and transformers are what the machine ships and `train.py` runs straight. On this PC (RTX 4090, shared) they run from `~/.village/engine/bay/recon-1867/venv-torch` (how to make it: the [facade-evidence skill](../../../.agents/skills/facade-evidence/SKILL.md)), every GPU job goes through `engine/heavy.mjs ml` with the `--vram` it uses and stays under five minutes, and a training runs as `train_here.py`, which takes `run`'s arguments:

```sh
export HF_HOME=~/.cache/vw-1867-staging/trainhere/hf       # DINOv2's weights (Apache-2.0, no account)
T=~/.village/engine/bay/recon-1867/venv-torch/bin/python   # from the repository root
L=engine/bay/recon/learn
CUDA_VISIBLE_DEVICES= $T $L/train.py features STORE --made FOLDER --real FOLDER --pictures     # CPU, once STORE/basis.pt is there
$T $L/train_here.py STORE OUT tune:0 --always eighth-E09,jones-E01 --steps 600 240 --together ...
node engine/heavy.mjs ml --label vw1867-train --vram 6000 -- env HF_HOME=$HF_HOME $T $L/train.py read $OUT/tune-0-E01.pt STORE FOLDER ANSWERS.npz
```

`train_here.py` queues one job after another. Each trains for 3.5 minutes (`--minutes`), saves the whole state in `OUT/keep` (weights in full precision, optimizer, schedule, random number states) and gives the card back. Stopping it loses nothing: the same command goes on. A job waits its turn in the machine's queue, so the wall-clock time of a training depends on who else is on the card. `VW_HALF=float16` reads and trains in the precision of a T4; without it the 4090 uses bfloat16.

Checked on December 18, 2026 with round 2's `tune:0` weights and its fold without E01-E03, W06, W08, in float16:

| | Colab (T4 at a third of its clock) | this PC |
| --- | --- | --- |
| reading six walls: cells whose kind differs from Colab's answer | | 17 of 56,831 (0.03%); bfloat16 on three of them, 0.15% |
| shared start, 600 steps | 1138 s | 205 s |
| the fold, 240 steps | 410 s | 124 s |
| `mean found` over its 9 real walls, net alone (last and mean weights) | .548, .546 | .549, .561 |
| panes joined of 295, after `shapes.py` (last and mean weights) | 122, 114 | 129, 138 |

Round 1's two seeds are .023 apart in `mean found` on these walls and 9 to 16 in panes joined. On the nine real walls `mean found` is within that gap; the mean weights join more panes than it (and miss 29 where Colab's missed 33). This is not shown to be the same run: on the ten made-up walls `mean found` of the mean weights is .80 on both, but of the last weights .80 here against .825 on Colab (`net alone`), the shared start's loss differs from the first sixth at the same seed, Colab's library versions are not recorded, and which made-up sheets it trained on is inferred (all 164 of the second generator, less the held seeds). One fold, one run. The two jobs took 3.7 and 3.6 minutes of the card and waited 14 and 32 minutes for it.

**A wall as whole things** (`learn/things.py`, December 16, 2026). This is the form, what it can hold, what it is taught from, and what a net that places things came to.

*The form.* A wall is a list of things with a layer of cells under them. A thing is one row of whole numbers: what it is (window, door, opening, shutter, awning, grille, sign), its box, the kind and depth of its fill, an arch at its head or foot, a lean or a slant, its rim and where its bars stand in an upper and a lower part, its casing at each side, and the group it is part of. A group draws nothing: a shopfront or an entry is the things in it. A bay is not a thing, since the wall line already turns there (`turn`). Painting goes casings first, then insides, what hides last. A thing covers its place completely, so the layer cannot mend what a thing says wrongly. Cornices, hoods, bands, panels and steps stay in the layer. `paint` makes the sheet's `kind`, `out` and the owner of each cell; `read` goes back. No number in it says what a house is like.

Depth is kept apart from outline and kind. `DEPTHS` names the four numbers that hold it (fill, lean, rim and bars, casing), `source` says for each whether it was read from a label, measured in 3D or guessed, and `stand` sets one later without moving a cell of anything else. So the volumes of `mv/volume.py` can set how far an awning, a sign or an entry stands out or in, as a robust middle over the cells `paint` gives that thing. That fit is not built. A cornice is in the layer and a bay in the wall line, so neither has an outline of its own here: the fit needs the layer's connected pieces for the one and the faces of `turn` for the other.

*The ceiling.* The 31 labelled walls (`labels4/sheets`) read into things and painted again, the layer not allowed to say any kind a thing should hold:

| | lost | asked |
| --- | --- | --- |
| panes | 2 missed and 2 joined of 1,255 (.3%) | under 2% |
| signs | 0 of 106 | under 2% |
| doors | 2 of 47 (4%), both one cell | under 2%, **not met by count** |
| openings | 8 of 81, all under four cells | |
| false parts | 1, a row of seven cells | |
| cells of glass, frame, door held by a thing | 100%; right 99.9, 99.4, 99.5% | 85% |
| depth of the cells things hold | 4.7% differ | |

That is 932 things in 100 groups, 30 a wall; 88 are under four cells, where a thing is hardly worth it. The layer keeps 63% of the known cells: wall, and four fifths of the trim. `things.py SHEETS` prints each wall. The prices in it were chosen on these same walls, so this is what the form can hold and not a clean test of `read`. Six of the labels (E01-0, W02-0, W03-0, W03-1, W03-2, jones-W01-0) were changed after these sheets were cut.

*What a person would point at*, all 31 opened at full size: the carved gate of W02-0 falls into a dozen scraps; a sign with a ragged outline becomes two or three boxes; windows with a pointed or uneven head are off by a few cells at the corners; a bar that is not level or upright, and a fan of bars that spread, cannot be said; a fire escape stair is one slanted sheet; where a whole bay is trim the casing has no edge and is left unmeasured; a window whose bars step is two things.

*Made-up fronts.* `synth.py` now saves with each sheet its `things`, `of` (the owner of each cell) and `hides`: for every view and cell, what the photograph shows there in front of the wall (tree, car, person, pole, street, cloth; a building, which is also its own jamb before the back of a deep entry; out of view). The parts are tagged where `styles.py` draws them, and what is drawn did not change: five seeds gave the same cells, and the same mesh before it was cut into one object for each kind of thing that hides. No picture was compared. Sheets were already whole walls, only `train.py` crops. On 50 made-up walls the program finds 470 windows and doors, the maker says 484, and 435 boxes are the same; so labels can be read by the program. Five fronts (seeds 10066 to 10070, 11 walls, drawn small on this PC, 29 to 71 s of drawing each) lose none of 340 panes, 11 signs, 6 doors and 64 openings; 62 of those openings are the gaps of one balustrade, each a thing of its own, which a net should not be judged by. Sheets drawn earlier need no new drawing for their things, `read` makes them; only `hides` needs one.

More glass and ornament and fewer shutters is not a change of numbers. Other chances for shops, garages, rollers and window widths moved glass from .143 to .140 and shutters from .034 to .027 over 42 seeds, so it was taken back. The gap is in the layouts: six of the seven styles draw garages or rollers, and their floors are too bare.

On a Colab machine, with `learn/{front,styles,ornament,synth,synth_render,sheets,things}.py`, `unroll.py` and `world.py` under `/content/c` (building and answering were tried with only these in an empty folder; drawing was not), Blender 4.2 in `/content/blender`, and `numpy scipy pillow pyproj opencv-python-headless`:

```sh
python3 "$LEARN/synth.py" run 10126 10325 --out /content/sheets --work /content/work --hands 8 --samples 8 --blender /content/blender/blender
```

200 fronts, about 400 sheets: 2.9 hours and 10 units at the 52 s a front and 3.43 units an hour measured before on a `v5e1` machine, whose 24 processors do the drawing. Not measured again since the pass that says what hides the wall was added.

**A net that places things** (`learn/place.py`, December 16, 2026). It does not pass the rule set for it, a third fewer missed and joined panes with fewer doors, openings and signs lost and no more false parts. On upper storeys it misses and joins fewer panes than the cells, though not a third fewer over all of them; on ground floors it loses more than it gains.

*What it is.* A `Reader` of `train.py`, frozen, gives 128 numbers a cell with all views joined. One small head says at every cell whether the middle of a thing is there, of which kind and how far its sides are; the best 200 of a wall are kept. A second cuts the numbers inside each box to a fixed size and reads the bars (averaged down columns and along rows, so a bar is whole or absent), split, rim, casing, arch, depth and fill. The things `things.read` finds in the cells are offered as boxes too. `choose` puts them on the wall from the surest down; the layer under them is the cells with everything a thing should hold taken out. How much the cells' vote counts and how far two things may overlap were set on made-up walls. How sure a thing must be was not: it is where the false parts of the scored walls come out like the cells' (made-up walls gave 218 to 225 there, the cells 198).

*How it was tested.* 21 labelled walls of Valencia, every one read by a Reader and heads that never saw its front. 1500 steps a fold, 15 minutes on an L4. First run: 34 to 37 labelled walls and 124 made-up ones. Second: 23 more labelled walls from other streets, and the Reader's `last` numbers beside `look`.

| 21 walls | panes missed of 727 | joined | split | signs lost of 81 | doors lost of 35 | openings lost of 47 | false parts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cells, then `shapes.py` | 185 | 251 | 3 | 36 | 9 | 36 | 225 |
| cells read with `bars`, then `shapes.py` | 218 | 161 | 10 | 37 | 9 | 36 | 241 |
| things, first run | 187 | 123 | 19 | 45 | 9 | 42 | 238 |
| things, second run | 142 | 150 | 20 | 48 | 11 | 42 | 251 |
| second run, surer | 177 | 147 | 18 | 61 | 12 | 43 | 214 |
| second run, given the true boxes | 71 | 159 | 30 | 6 | 7 | 16 | 159 |
| the same boxes moved a cell, sides read again | 114 | 135 | 30 | 10 | 11 | 22 | 220 |
| true boxes, bars guessed from kind and size alone | 68 | 313 | 100 | 6 | 3 | 13 | 138 |

| at the same cuts | panes missed | joined | signs lost | false parts |
| --- | --- | --- | --- | --- |
| 8 upper storeys, 368 panes, 3 signs: `bars` and `shapes.py` | 146 | 73 | 1 | 70 |
| things, first and second run | 74, 52 | 94, 111 | 2, 3 | 52, 57 |
| the same without one front whose transoms have 12 cm bars, 148 panes: `bars` and `shapes.py` | 7 | 31 | 1 | 57 |
| things, first and second run | 7, 5 | 3, 3 | 2, 3 | 33, 40 |
| 13 ground floors, 359 panes, 78 signs: `bars` and `shapes.py` | 72 | 88 | 36 | 171 |
| things, first and second run | 113, 90 | 29, 39 | 43, 45 | 186, 194 |

Here a storey is a whole sheet, so a shop's transoms count as ground floor. The split was looked at after the result, on five fronts, and leaving out one front was a choice made then too. Over all eight the panes missed and joined are 23 to 26% fewer, not a third. It needs a check on fronts nobody has read.

*What it says.*

- **The boxes are the limit, not the bars.** With true boxes, the heads bring back 123 to 131 of the 222 dividers the cells miss, and guessing from size alone brings back 55. So the numbers do hold the bars, and `fine` was not tried.
- **On the ground floor too little is found**, and what is found is not sure enough to stay. On walls it learned from the first run finds about 80% of the windows, against 56% on others. The second run had 23 more labelled walls, 16 of them ground floors, and it hardly moved; but it also read other numbers, so the two cannot be told apart, and its Reader never learned from those walls.
- **Whole doors come out better, other whole things do not.** One to one, of the right kind, second run; the cells are read into things after `shapes.py`. Ground is below four metres here.

| found | of | among the 200 proposals | after choosing | cells |
| --- | --- | --- | --- | --- |
| doors | 28 | 23 | 19 | 12 |
| windows, ground | 150 | 72 | 50 | 36 |
| windows, upper | 149 | 117 | 97 | 106 |
| openings, ground | 29 | 12 | 3 | 6 |
| signs, ground | 67 | 26 | 14 | 16 |
| groups, ground | 48 | 40 | 9 | 15 |
| groups, upper | 11 | 11 | 0 | 5 |
| awnings | 3 | 3 | 1 | 2 |

  False doors 8 against 75, false windows 123 against 305: the cells leave scraps. Yet by cells painted the things lose 11 doors and the cells 9, since a door there counts as kept when half of it is called a door, whatever its outline. Groups fall because the net is not sure of them, not because something else stands there.
- **The cells' chances may not veto a thing.** Alone they turn down 162 of 194 dividers the cells had missed. They count for half a vote.
- **"Openings lost" counts crumbs.** 33 of the 47 labelled openings are under six cells at their narrowest. Of the 35 doors and openings wider than that the cells lose 9 and the things 12.
- Keeping the cells' doors, openings and signs where no thing stands, or setting the cut for each kind apart, did not help on the whole wall.
- OWLv2's saved detections would add nothing for doors (no door the 200 proposals lack, 157 false) and for signs 10 more of 79 for 332 false ones.

*Why the ground floor is missed* (December 17, 2026; `learn/misses.py`, the 13 Valencia ground floors, second run, 108 of the 173 misses opened beside the photographs). Two in five misses are scraps of the label, not things. Nearly all the rest are in plain sight, and the heads do not carry over to a front they were not taught on.

| one cause for each thing not on the wall after choosing, the first that holds | share of 173 |
| --- | --- |
| the label: a strip of frame or a piece of a letter, 1 or 2 cells wide, that `things.read` calls a window, door or sign | 38% |
| the label: box or kind doubtful by eye (a lower bound: only the opened ones were judged) | 6% |
| hidden, or clear in one view only | 2% |
| too thin: lettering 10 cm high, or under 25 photograph pixels across | 12% |
| no box of the 200 fits, though a small classifier names the true box | 12% |
| neither the Reader's numbers nor DINOv2 name the true box | 16% |
| a box fits and is named, choosing threw it out | 9% |
| the true box lies over the 4.8 m that were read again: not measured | 6% |

The order matters: causes overlap, and a scrap is never asked whether it can be seen. The last three named causes are good to a few points: the classifier names only 78% of the things that were kept, so "neither names it" is an upper bound. A truck or a parklet roof was called building by the masks in two of the opened ones, so hidden is a little low.

- **The scraps hid the score.** 52 of the 150 "windows" on these ground floors are one or two cells wide, and all 43 of those opened were strips of a frame or sill, or a slice of a larger window. `read` covers an uneven region with boxes and these are what is left over. Of the 21 signs one cell across, all opened, 8 are strokes of four big letters, 2 lie on nothing, 1 is doubtful and 10 are real lettering. 84 of the 534 ground-floor windows the heads are taught are such strips. `misses.py` therefore counts windows and doors of 40 cm and up, signs of 30 and openings of 60; small lettering is left out with the scraps. At 112 false parts the second run has 123 of 168 among its proposals and keeps 85: windows 71 and 51 of 97, signs 19 and 12 of 33, openings 10 and 3 of 14, doors 23 and 19 of 24.
- **The heads do not carry over.** Real things kept: 30% on 8 ground floors of three streets nobody had learned (first run; 100 things, four of the walls counted twice), 51% on the 13 of Valencia (second run), 70% on walls taught the ordinary way, and 94% on the first 8 and other late walls, which the second run showed nearly three times as often. On those 8 the frozen numbers, the views and the number of boxes are the same before and after. So sight, pixels and the cap do not stop the heads. Part of the rise is how often a wall is shown, not how many there are.
- **More boxes are free and do nothing.** Every wall fills the 200. Counted over 161 things with a slightly higher ground line, the lowest 4.8 m read again, at about 110 false parts: 200 boxes hold 123 and keep 80; 800 boxes from a threshold of .002 hold 127, keep 81; a budget for each kind 126, 80; six more sizes round the 150 surest middles 138, 84. A cut for each kind, looser suppression: nothing.
- **DINOv2 on enlarged crops is no better than the Reader.** A small classifier on the same 823 boxes, true, shaken, moved off and strange, whole buildings held out, two seeds, mean right over window, sign, opening, door and nothing: the Reader's 256 numbers a cell .67 and .68, frozen DINOv2 base on each box cut from its two best views and enlarged to 224 pixels .66 and .69, both .74 and .72. DINOv2 is better on doors (.71 against .60), the Reader on windows (.83 against .70). Over 140 pixels both name 9 of 10, under 40 half. Used to put the net's own proposals in a new order at 112 false parts, where the net alone keeps 83: with the Reader 85 and 84, with DINOv2 85 and 81, with both 86 and 81, with nothing but the size of the box 85 and 84. These classifiers saw only the other Valencia buildings, and the Reader is the shared start that learned no Valencia front.
- **More buildings still help.** The same classifier taught on 2, 4, 6 and 8 buildings is right on .62, .67, .70 and .72 of the boxes (window, sign, opening, door, nothing; their mean). In the heads the direct sign is weak: 23 more walls, 16 of them ground floors, took the real things kept from 80 to 85 of 168 at 112 false parts, one seed, and that run also read other numbers.

*What to do about it.* Leave the scraps out of teaching and counting, then draw the curve downwards before anyone labels: heads on a quarter, half and all of the labelled ground floors, everything else equal, two seeds, and once all of them shown three times as often, since that alone may explain part of it. If all is not at least 8 of the 168 better than half in both seeds, labels are not the answer. If it is, label 50 and then 100 more ground floors. Only about 15 usable ones are left unlabelled on the streets already on disk (Valencia E04 E05 E06 E07 E09 E10 E14 W04 W05 W07, 8th Avenue E06 W01 W08 W14, Jones E04; E07 and E09 touch the kept E08, so their ends must be closed), so the rest needs new shop streets.

```sh
python learn/misses.py SHEETS,MORE_SHEETS ans-E01.npz ans-W01.npz ans-E11.npz       # real things kept at 112 false parts, walls it was and was not taught on
```

**The label curve, begun and not finished** (December 17, 2026). The rule was fixed first: heads in the first run's configuration, the same made-up sheets, upper walls and Readers, scraps not taught; a quarter, half and all of the labelled ground floors (nested, split by building), and all with each ground floor listed three times; 13 Valencia ground floors, each by the fold that never saw its front, two seeds, `misses.py`'s real things at `place.py`'s own cut. Labels are the answer only if all keeps at least 8 more than half in both seeds with at most 5% more false parts. **It is not decided**: the machine held one training at a time, about 11 minutes each, and only one fold of three ran (5 walls, 85 real things).

| arm, seed | ground floors taught | lessons each | windows | signs | openings | doors | kept of 85 | false parts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| half, 0 | 20 | 79 | 27 of 52 | 2 of 14 | 1 of 8 | 9 of 11 | 39 | 60 |
| all, 0 | 40 | 52 | 23 of 52 | 3 of 14 | 1 of 8 | 7 of 11 | 34 | 60 |
| half, 1 | 20 | 79 | 29 of 52 | 2 of 14 | 1 of 8 | 6 of 11 | 38 | 66 |
| all, 1 | 40 | 52 | 27 of 52 | 2 of 14 | 1 of 8 | 7 of 11 | 37 | 54 |

On these five walls twice the ground floors did not help: `all` kept 5 fewer than `half` at the same false parts (seed 0) and 1 fewer with 12 fewer false parts (seed 1). For the rule to be met, the other eight walls (83 things) would have to give `all` 13 and 9 more. Do not read a verdict from it: `half` also shows each of its floors one and a half times as often, the same confusion of number and exposure the curve is meant to take apart. The fourth arm needs a new rule before it is run: the labelled walls get half of 1500 steps' lessons, so listing each ground floor three times gives each only 1.25 times the lessons of `all`. A real "three times as often" needs about 3,600 steps with the tripled list. What is left of the four arms is some 20 trainings, about four hours on a T4.

*What a person sees.* Upstairs, whole windows with straight bars. Wrong, worst first: awnings and dark doorways gone where the cells had them; holes in the wall in a row of transoms, where one window was found as several and some not; three door boxes piled on one pair of doors; boxes of railing and window piled on a fire escape; sign scraps inside shop windows; windows that are alike read with different bars; arched heads drawn square.

*Next.* Upper storeys: see the check on unseen fronts below. Shopfronts: let the Reader learn from all labelled walls first and then fit these heads again, one run. Attention among windows that are alike would mend their bars, not the shopfronts.

**Two faults of the reading, fixed** (December 17, 2026). A sash came out with two level bars a cell apart: `thin` counted the chance beside a drawn bar a second time, as a crest two cells on. A pair of doors got three door boxes: `choose` let two of one sort overlap by up to half, and now a door goes no more than a quarter over another door, window or shutter, one shared column or row aside. On the 21 Valencia walls, with the second run's heads, level bars doubled go from 5 to 3, piled boxes from 14 to 12, and no count gets worse (false parts upstairs 57 to 55). Windows that overlap windows are left: dropping them too lost panes.

**The split by storey, checked on unseen fronts** (December 17, 2026). It does not pass. The rule was fixed before any number existed: things upstairs (a mass whose name does not end in `-0`), cells read with `bars` then `shapes.py` on the ground, heads and Readers that never saw these streets, `place.py` as it then was. It passes if upstairs misses and joins at least 20% fewer panes with no more false parts and no more doors or signs lost. 23 labelled walls of other streets (7 upper, 16 ground), each answered by all three folds and the three added up:

| | panes | missed | joined | split | signs lost / false | doors lost / false | openings lost / false | false parts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| upper: cells | 492 | 31 | 104 | 9 | 5 of 9 / 3 | none there | none there | 85 |
| upper: things | 492 | 31 | 1 | 12 | 9 of 9 / 5 | none there | none there | 99 |
| ground: cells | 1089 | 234 | 278 | 68 | 102 of 195 / 73 | 21 of 99 / 52 | 7 of 18 / 25 | 504 |
| ground: things | 1089 | 306 | 93 | 75 | 116 of 195 / 68 | 40 of 99 / 16 | 13 of 18 / 6 | 535 |

An opening here is at least 60 cm wide and 100 cm high. Counted as before, ground floors lose 49 of 63 by cells and 58 by things, with 88 and 11 false; upstairs there is none either way.

Upstairs the panes pass by far (missed and joined 135 to 32, 76% fewer, in every fold) and the other two conditions fail: 14 more false parts, more in each fold, mostly glass and trim, and 4 more signs lost. With the two faults above fixed it is 31 and 99, still a fail. Beside the photographs, sashes come out whole, regular and with their bars, far better than the cells. Wrong, worst first: on one house of deep bay windows the side windows are lost or doubled and a wide one is one blank pane or nothing; sashes get an upright bar they do not have, or two level bars; casing and sills are ragged and differ between windows that are alike; signboard tops and a house number at the foot of a wall are gone. Some of the false signs are real paper notices in the windows, which the label leaves out. Nothing was tuned on these walls and no street answers were written.

**A mixed answer upstairs** (`learn/mix.py`, December 17, 2026). The rule above stays failed; this is what goes to judges in the game instead. An upper mass keeps today's answer (`bars`, then `shapes.py`) and takes only the **windows** of the things net. Signs, doors, metalwork, shutters and awnings of the cells are never painted over, and a window more than half on a door is dropped. What is left of the cells' ragged window goes (the ring one cell round, and up to 40 cm round it when most of that patch is under placed windows) and takes wall or trim, the commoner round it. A patch mostly outside stays, so a wide window nothing was placed on is never a hole. The nets bring no casing of their own, so the cells' surrounds stay: clearing them took the white surrounds off a front that plainly has them. Ground masses are today's files byte for byte. The answer files hold the cells with the chosen windows beside them (`things`, `sure`), and `street.py` lays them on last: first the fire escapes come out and the wall behind is made whole, then the windows go on. Laid on earlier they hid iron that `metal.py` looks for (15 platforms found of 18) and the iron cut them.

| labelled upper walls | panes missed + joined: cells / things / mixed | false parts | signs lost |
| --- | --- | --- | --- |
| 8 of Valencia, 368 panes, each by the fold that never saw its front | 221 / 170 / 171 | 68 / 53 / 73 | 1 / 3 / 1 of 3 |
| the same without panes 1 or 2 cells across in the label, 180 panes | 46 / 12 / 13 | | |
| 7 of other streets (looked at before, not unseen), 492 panes, three folds added up | 135 / 31 / 27 | 85 / 99 / 88 | 5 / 9 / 5 of 9 |
| the same without the scraps, 414 panes | 99 / 17 / 17 | | |

False parts of the mixed answer by kind, Valencia and then the other streets: trim 14 and 20, glass 21 and 37, frame 29 and 28, the rest 9 and 3. A second rule, dropping an upright bar of a narrow sash that the cells' chance of `frame` does not bear, is **not** in: on the Valencia walls that chance does not tell true bars from false ones (true from .18, false up to .53). What a person still sees: a ragged wide bay window stays as ragged as today where no window was placed on it; windows that are alike still get different bars; fire escapes hide and cut the windows behind them; one front with 12 cm transoms stays joined; and in the painted street the new sashes' frames and bars are greyer and fainter than the white ones of today, and fewer panes come out dark.

```sh
python learn/test_mix.py                       # seconds, no GPU
```

```sh
place.py cache STORE WEIGHTS.pt,... FOLDER ...  # frozen Readers' numbers for every wall (GPU)
place.py offer STORE                            # the things the cells show
place.py train STORE THINGS.npz OUT E01 W01 E11 --title run --more   # heads for each fold, and their answers
test_place.py                                   # 0.2 s, no GPU
test_misses.py                                  # 0.2 s, no GPU
```

The CMP Facade Database is CC BY-SA by its page. It has no scale, which was guessed from its windows, and no sashes. Mixed in, it gave .03 on one seed and wiped out window frames on some walls.

Valencia is for development. Haight, Outer Sunset and North Beach are only ever tested on. Real streets to train on come from elsewhere. Test labels are never made by `parse.py`: it once called a door a window, and a label would carry that on.

### Putting answers in the game

To go from a folder of net answers to a private playable street in one command, set `VW_RECON` to the survey folder and run the following command here.

```sh
python learn/street.py CELLS SHEETS NEW_FOLDER --masks CACHE --dist FAST_DIST
```

Use a fast city build, local core and landmark baker from the same checkout. Each `ID-MASS.npz` in `CELLS` needs
`kind`, `out` and `colour`. Shapes use the winning kind. Keep the optional per-kind probabilities in `chance` for the shop check. In `SHEETS` give it
the matching sheet and `ID-MASS.views` with the photograph IDs in order. The command checks these IDs against the
reservation ledger before opening a sheet. It reads only the pictures, visibility, rays and face indices. On a cold cache use the
evidence environment with CPU torch, transformers and the cached UperNet weights pinned in `detect.py`.
Three workers fit shapes while the main process measures paint, with up to three CPU threads for segmentation.
Masks are reused only for the same sheet pixels in the same order.

The views of each front share one exposure solve. The net sets the exposure and the bright shapes set the colour of
the light (see `measured.balance` above). Before saving, `street.check_neutrals` rejects paint over .02 chroma where
most views saw a neutral. It checks the surviving measured shapes, skipping guesses and cells replaced by a different
kind behind a fire escape. Where no view has a single clear pixel, a flat guessed wall takes the commonest visible
wall paint. Without any visible wall it uses the commonest visible solid colour, or neutral grey when there is none.
The `guessed` flags follow the cells into the solid.
No hand readings or labels supply paint or geometry.

**Fire escapes** (`learn/metal.py`, December 17, 2026). A sheet holds one depth a cell, so a light iron balcony came out as a
solid box over the windows. Now the iron leaves the sheet and is written beside it as bars (`bars` and `iron` in an answer).

- *Found* from the net's metalwork: at least 2 m wide, 90th percentile at least 60 cm out of the wall, over 2.8 m, with building
  round it. Window boxes, flat grilles, gates and the escape of the house next door fail one of these.
- *The wall behind* is the net's next choice of wall, trim, glass or frame, marked guessed. Only cells the iron hid, or whose
  windows are straighter without it, change.
- *Placed* by the photographs. Each view is laid on planes 60 cm to 1.4 m before the wall. On the iron's own plane the lines of
  floor and rail stop at one place in all views. Where that is faint the net's own ends stand, and the platform is marked guessed.
- *Drawn* at 10 cm: floor slats 20 cm apart whose outer edge is the lower rail, a top rail, balusters, end rails, brackets, one stair
  between floors, one ladder over the roof. Brackets, slats, and any stair or ladder the views do not show are marked guessed.
  Brackets stop one cell short of the wall: touching it, they sent the whole load down a few columns, and the baker rejected E12.

Balusters stand 50 cm apart, real ones 12. Share of a bare railing that is open, by the size of cell the baker keeps:

| Apart | 10 cm | 20 cm | 40 cm | 80 cm |
|---|---|---|---|---|
| 30 cm | .63 | .27 | 0 | 0 |
| 40 cm | .72 | .45 | 0 | 0 |
| **50 cm** | .78 | .56 | .14 | 0 |
| 60 cm | .81 | .63 | .26 | 0 |

At 20 cm cells the 50 cm gaps come out one or two cells wide, so a row is uneven. At 40 cm nearly every railing is a band, and at
80 cm the whole escape is a slab. A baker that left out coarse cells holding iron alone would mend the far levels. It does not yet.

`python learn/check_metal.py NEW_FOLDER NEW_FOLDER/solids` reads the finished cells square on and fails when less than .65 of a
railing, or less than .55 of an escape, is open. Over the 24 Valencia fronts the old cells fail on all 18 platforms (railings
0 to .61 open) and the new ones pass on all 18 (.69 to .82). Limits were chosen without E12 and W03. Those two passed on first
sight, but showed three faults that were then mended: the bracket load, an edit that reached into a shopfront, and iron that runs on
over the seam of two masses. So they are no longer a clean test of those three.

Still wrong: one balustrade in a recess of W03 is drawn as a platform; the top platform of W03 stands about half a metre low, because it
crosses a seam; W03's upright ladders between floors are drawn as slanted stairs; a closed or patterned railing is drawn as plain
balusters; the drop ladder under the lowest platform is not drawn. Every escape gets a ladder to the roof, guessed where none is seen:
Clement W04's photographs do not show one. On Divisadero W05 the wall put back took the brown of a patch beside it, and the lower
platform is about half a metre short. Nobody has looked at any of it in the game.

**Closed gates** (`learn/gates.py`). A shop gate has two planes. The answer holds the guessed glass, recessed
joinery or dark lining behind it. The extra `gates` array carries the bars, their signed depth and paint, and a
flag for the lining. The bars close the entrance. Only the openings between them reveal the back. Both layers
carry guessed provenance. A measured walk stays clear.

The fitter uses the original metalwork votes in the bottom 3.5 m of mass zero, including a screen that the
shop pass marked unknown. It skips returns along party walls. A trough in those votes over a pier separates
adjoining gates. In clear photographs it looks for repeating lines 7.5 to 35 cm apart. Thin bars can give
a stronger signal at half their spacing, so it checks the longer repeat too. Two opposite slopes at the same
pitch give a folding lattice. Uprights and square mesh get straight bars. A plain metal leaf or a shutter with
strong horizontal slats stays solid. The fitter samples the colour of the repeating light or dark ridges and
uses the brightness of wall and trim in each view to correct exposure. It cannot recover the exact contents
of a dark shop. The original unknown list still describes what was hidden.

At a real spacing of 10 to 20 cm, one-cell bars merge when the baker doubles the cell size. The grille keeps
an upright about every 40 to 50 cm or a diamond about 80 cm wide, with overlapping steps so the diagonals
hold together. On a 3.2 by 2.4 m sample at 20 cm resolution, uprights leave 42 to 52 percent open and a
lattice 27 to 29 percent, depending on grid alignment. At 40 cm the lattice can close up. Where grade buries
the bottom rail, the fitter repeats it above the walk if at least 60 cm remains.

`python learn/check_gates.py CELLS NEW_FOLDER/game SHEETS CACHE` reads the original predictions, the
photographs for solid exceptions, the folded solids and the installed cells. For street-facing panels of at least
60 metalwork cells spanning at least 60 cm each way, it requires visible bars and at least 30 percent of occupied
samples reaching more than 12 cm past them. A solid patch 60 by 100 cm in either orientation fails,
as does a gap 60 cm wide and 1.8 m high above the pavement. On 24 Valencia fronts, the old cells fail on all 18 panels
and the new cells pass on all 18. The check reports how many samples survive in the game. At E09 only
163 of 1,365 remain above ground. The folded gate is visible in full only before packing. The lattice
is coarser than the photographs and the paint can pick up a cast from the surroundings. These checks
use the CPU. The appearance in the game is still untested.

**Ground-floor evidence.** Before measuring the paint, `learn/shop.py` checks the lowest 3.2 m of mass zero.
It projects patches at the fitted depth into the unmasked photographs. Agreement needs two views from different
directions with texture at the projected position. A projection that cannot beat the wall plane goes flush.
A fragment in a display needs size, a vote for its kind and agreement between views. Otherwise the nearest
pane continues across it, with the usual dark lining. This cannot tell permanent lettering from stationary
goods in every case. A coherent recessed leaf or opening keeps a 60 cm wide, 1.8 m high approach to its
back plane, even if the last 40 cm at the foot are masked. Clearing the whole width of every recess took
support away from four fronts. The fold preserves headroom when the survey height rounds down. The solid
lists continuous air cuts at least 1.8 m high from its base in `doorways`, so the baker keeps supports out.

`learn/displays.py` fits neighbouring lights together up to a turn, an entrance or a change to inset glazing.
It takes the sill from the lower light, so a wider transom can overhang it. A run of frame across at least
half a light continues across the gap. Existing doors, signs and frames keep their own surfaces. A letter
or an object confirmed by two views can sit on a pane, with guessed glass touching its back. The backing
follows connected panes, frames and leaves through the bottom 3.5 m. This keeps a wide door or the head
of a tall window from changing thickness where the patch search ends. The fitted courses stay level as
the paving rises or falls. A completely screened area keeps the guessed wall.

The optional `display` sheet is a byte per sample. Zero or an absent sheet uses the original fold.
One leaves air to a dark lining 80 cm behind the pane. With `--dist`, `learn/shop_support.py` tries
the structural solver before packing. For a loose piece it can retain backing inside a frame (2),
bring the lining to 40 cm (4), then restore the old lining (3). It starts at the failing columns,
widens to the affected opening and finally tries the whole front if needed. The street command
prints the front and half-open column ranges on every change. To locate detached pieces even when
no post is overloaded, `pack.mjs --diagnose` prints the lowest loose world cell per column in x,z order.
The ordinary pack and skin checks still have to pass together.

The unknown list beside each ground-floor sheet holds stretches left for completion. Each `box` is [left, top, right, bottom] in
10 cm sheet cells, right and bottom excluded. `why` explains the gap, `blocked` lists views blocked from
the shop and `masked` those with less than half the region clear. A broad screen at conflicting depths can
hide the shop even in views that see the screen. These stretches become flush wall in the sheet's measured
paint. Their cells and the other inferred corrections carry the same guessed flag into the solid's
`frontGuesses`. The baker's separate repair log only records changes made during packing.

Without `--dist` this stops at `NEW_FOLDER`, ready for `block.py --answers NEW_FOLDER --bearing --pavement`.
With it the command reports omitted fronts, refuses partial fronts and builds `NEW_FOLDER/solids`. It then packs the
street, checks the exposed skin, runs `check_ground.py`, `learn/passages.py`, `learn/check_leaves.py`, `learn/check_gates.py` and `learn/check_support.py`,
checks the installed paints with `learn/check_paints.py` and compares the installed cells in the game
with `check_pack.mjs`. That last step needs a GPU:
`--no-page` leaves it out and says so.
A failed check exits with an error. Play the resulting `NEW_FOLDER/game/dist`.

The survey, sheets and solved cameras use metres above NAVD88. The city subtracts `bake.SEA` (1 m) before
writing BAY1 heights. Both `block.py` and the standalone `solid.py` apply this translation to the whole folded
solid once, including its roof, openings and supports. Regenerate old solids. For pictures of a packed street,
run `python beside.py packed SURVEY_SHOTS GAME_SHOTS` before `photograph.mjs`. Use only solved photograph
centres as input. Keep walk cameras already measured in the game unchanged.

The street command passes `--pavement`. The engine locates the kerb and the first free cell beside each shop.
On private copies of the fine tiles, `pavement.py` continues the walk across half-metre yard and grass samples
at the wall and in its recesses. It leaves a metre beside the road alone. Only the low three cover bits change.
The baker leaves the raised cap to the city even where the replacement owns the air above it. The packer
installs the same tiles and updates their hashes and streaming packs. Regenerate the solids if the input city changes.

On slopes only the missing bottom cells at each column are continued, including air in a cut. The guessed room
slab follows the median walk where the storey height allows. For each street-facing door component reaching the
bottom metre of the answer, the fitter takes the median position and depth. It requires at least 36 door cells
spanning 60 cm vertically to reject isolated fragments. It leaves 30 cm for a party wall, preserves existing wood
and glass and marks any added leaf cells and clearance cuts as guesses. This gives a clear approach from 1.3 m
in front of the shop to a closed door. The doors do not open.

Each row of `approaches` gives the first and past-last sheet column and the signed depth in cells.
If seating a shut leaf would put either of its two courses in that measured space, the fitter moves
the leaf back just far enough to clear it. `python learn/passages.py NEW_FOLDER NEW_FOLDER/game`
checks those recesses in the installed cells from the survey foot, in addition to the walk from street grade.
**A leaf in every entry** (`learn/leaves.py`, December 17, 2026). The answer says `opening` for the back of many
entries, which has no cell, and the street showed a black hole. After the measured doors are seated, every surveyed
approach gets a whole leaf on its own plane, made by `build.door` (`inset`: the handle in the leaf's face, a solid leaf
inside its stiles): as wide as the recess is open there, to 3 m, with fixed lights beside a pair of leaves and a transom
over a head above 2.3 m. Where only part of the way is joinery, the old pieces are drawn over, never patched round.
Where the way is already filled, it keeps its cells, and any slot or hole left in the opening is filled with the nearest
of them. The lining that hangs in front of the plane goes. Painted or glazed comes from what stands at that entry: the
net's own door or glass cells first, then the colour the photographs show at that depth (`behind` in the answer), and,
where neither says, the commoner sort of that kind of entry: glazed between shop panes, painted otherwise. The build
log says which. A front that ends on a street (no neighbouring front within 1.5 m) has a corner there, and a leaf
deeper than 40 cm stops as far short of it as it is deep; an approach left with less than 40 cm gets none. All these
cells are guesses. `leaves.OPEN` lists by front and approach the ways through the photographs plainly show, E03-0 and
E04-0 (open garages); they get no leaf.

`python learn/check_leaves.py NEW_FOLDER NEW_FOLDER/game DIST` reads the built cells and fails by name. In every column
of an approach there is at least 1.9 m of joinery or glass in the 2.1 m over the pavement, on the approach's plane, and
not all of it black. Across the whole opening, up to the leaf's head, at most 5% meets nothing or the dark lining. No
more than 3 cells of lining hang in front of the leaf. No leaf stands at a street corner past where one can. Air is not
counted as a hole where the front's solid has a cell that the pack gave to the building next door, or in the walk to a
measured leaf; a column whose whole foot went that way is left out. Nobody has judged these leaves in the game yet.

`python learn/check_support.py NEW_FOLDER NEW_FOLDER/game` counts visible frame supports, backing restored
behind opaque members and concrete repairs separately. It traces rays to eye height 1.6 m above the survey foot, 4 m outward
and 0 or 4 m to either side. These are three samples of visibility within one front's volume.

To repeat just the ground check, run `python check_ground.py NEW_FOLDER NEW_FOLDER/game FAST_DIST`.
It compares the private tile changes to the original city and samples the decoded street wall every 10 cm
along its surviving length. The report lists end trim, open thresholds, maximum distance to the quarter-cell ramp
(limit 5 cm) and missing pavement or contact. The plain footing cannot count as the wall. At an opening it checks
the pavement and the first cell of air. For each door from the answer it checks the rise from the adjacent walk
(limit 20 cm) and sweeps a 60 cm square, 1.8 m high, through the installed game cells. The step list uses
`?` for an incomplete leaf, `!` for an obstruction, `~` for a broken walk and `-` for no eligible door.

It also lists the stretches where the drawn ground buries a front: at least 60 cm over the lowest cell the front has
in a column, along at least 60 cm of wall. Past a glass door's 40 cm solid foot and one 20 cm step the glass is under
the ground. A front that climbs with its street is not listed. The list is a report, so `street.py` still passes;
`check_ground.py ... --feet` rejects such a stretch and any column floating over 20 cm above the pavement.
The original Valencia report found 12: seven of 75 cm and more, and five within 6 cm
of the bound. By the lidar:

- The rule at fault is the survey's `ground` (`fronts.py`): one height per front, the 10th percentile of the returns
  in a band before the footprint. On most fronts it is 5 to 35 cm under the lidar ground at the wall. Where the
  building stands on a raised yard it is far under: at E09 by 1.4 m, and the city's ground agrees with the lidar
  within 30 cm. Most of that 2.3 m ground floor is under the yard, and what the photographs show low on it may stand
  in front of the wall.
- At E07 and the end of E05 the lidar saw no ground along most of the buried stretch. The E07 photographs
  show stairs on the left up to the landing and a garage in front of the bay.
- At E04 columns 92 through 103 the city before paving is already a median 56 cm above the lidar.
  Changing the surface to pavement adds a median 11 cm. The installed excess is a median 68 cm.
- Some short stretches at a front's end may be the neighbour's yard or stairs, and are marked so.
- The city's ground stands about 22 cm over the lidar's on most fronts. That is the city bake's.

**Walking the block with the player's body** (CPU, separate from the build). Set `VW_RECON` to the survey.
Build the local core with `npm --prefix engine run core` at the repository root. From this directory run

```sh
python learn/test_check_walk.py
python learn/check_walk.py STREET PRIVATE_BASELINE
python learn/check_walk.py NEW_STREET PRIVATE_REPORT --against BASELINE_JSON
```

Each street holds the fitted answers, the game audit, the packed fronts and `game/dist`. Keep the reports private.
Both walks write walk.md and walk.json. Use the first JSON as BASELINE_JSON. The second walk fails on losing
any previously reached door, even if removed. A saved JSON object with just the `reached` array works too. Other misses
are reported. The check reads no photographs. It loads the release through `bay.hold`, feeds forward input to
`person.ts` at 60 Hz, and delivers messages locally to `mover.ts`. No jumping, edits, browser or GPU.

For each ground survey door, the mouth is the middle of its marked span and the target is its measured depth
behind that face. Start 3 m each way and 2 m out from the mouth. Where a cross street interrupts the pavement,
use the nearest paved sample on the same cross section and report the shift. Line up 2 m outside the wall,
then walk straight in. A stall gets a second try lining up 1 m out. The report keeps both the walk to the
survey position and a separate walk to the installed leaf. Walking to empty space earns nothing.

Match each leaf only once on its own front and mass. First maximise the number within both 1 m and a third of
the marked width in plan, then minimise total distance. Include added closures behind approaches. Verify at least
18 cells of wood, glass or shutter in each of six columns against the packed front and again in the game.
`NOT BUILT` means no distinct complete leaf. `MISPLACED` means the match exceeds the distance limit. Of the
rest, `REACHED` requires both walks to finish grounded within 30 cm of the installed centre (room for the body)
and within a 20 cm step plus half a cell of its sill. Otherwise the entry is `BLOCKED`. A failed route does not
rule out a detour. The solver gives a contact count. To locate the stops the check probes the stalled body's
leading faces with `world_stops` and a half-cell margin, matching the packed word at that position to a front
or the city tile. Positions and heights in JSON are game cells unless the field describes a survey width or
a placement error, which are metres. Upper candidates have no ground mark and are listed separately.

**The ground marks are not the truth.** `ground/*.json` is what the old hand-written reader found, so `MISPLACED` and `NOT
BUILT` compare one program with another. On the December 17 private block 11 of 37 marks were reached, 20 misplaced and six
missing; on the 13 ground floors labelled by eye, 35 of 36 entrances had a built door, gate or way in within a metre, 17 cm
off along the wall and 30 cm in depth at the middle one, while 13 marks found none and 7 marks had no entrance. Use the walk for
what it alone can tell: whether the body gets to what was built. Both walks reached 30 of 31 matched leaves. Straight walks 2 m out stopped at trees. Closer lines
ran corner to corner, crossing a strip without pavement material on the west. Starts beside a setback can be
inside a neighbouring building even on ground marked paved. From the continuous sidewalk the walker climbed
to E07 and the upper E09 leaf from both directions. Upper E04 still stopped at a wall. None of these tests
judge the appearance of steps, fences or doors, or open a leaf.

**Optional film**. `python learn/film_walk.py STREET REPORT_JSON PRIVATE_FILM` prepares a route
locally from the latest walk.json. It walks both completed lines and the crossing in one take, gives the last tree another 30 cm, and
samples the player's eye trace at 1.4 m/s. Append `--draw` only for an available Colab session. It uses
`colab_draw.py` to stage the game and warm seven views, then replays the trace in one served page and pipes
24 frames per second to FFmpeg for walk.mp4. The camera replay uses `openWorldPage` and `finished` from
`photograph.mjs` for startup and settling. The CPU run tests collision.

**A foot per wall column** (experiment, December 17, 2026). Keep the original build. In a separate folder, recut
the bottom sheets from their original pixels. Each street column takes the median of at least two ground returns
within 80 cm in front and 50 cm either side. Where there are too few, take the drawn height only on installed
pavement with a matching ground cell. The arrays `foot` (NAVD88 metres), `foot_source` (lidar, pavement or unknown)
and `foot_rows` (whole cells removed) travel with the sheet and answer. Unknown columns keep their old input with
a NaN height. A foot outside the old sheet needs fresh pixels and stops the cut.

```sh
python learn/wallfoot.py cut SHEETS BEFORE/game CUT ID ...
# On the reader machine, one folder per original fold, with that fold's saved basis and weights.
python learn/train.py read WEIGHTS STORE CUT READ.npz
python learn/wallfoot.py restore CUT READ.npz CELLS
# Put unchanged upper answers in CELLS. Use the original wall coordinates for paint and lettering.
python learn/street.py CELLS SHEETS AFTER --masks CACHE --dist FAST_DIST --no-page
python check_ground.py AFTER AFTER/game FAST_DIST --survey --feet --raised E09-1
```

The reader sees the foot on its last row. Pixels, visibility, rays and relief move together, with unseen padding
at the top. The inverse shift returns each surviving answer to its absolute row before fitting shapes. Below the
cut only plain backing remains. The regular street build still uses the original sheets.

`--survey` counts the doors listed in the ground survey even if a prediction disappears. It matches the horizontal
span, sweeps to the leaf and checks both courses of the threshold against the installed pavement. `--raised ID-MASS`
adds the walk across a yard to the doors of a specified higher mass. On E09 the ground survey lists no door.
The door in the photograph belongs to the next mass. In the baseline its sill is within 20 cm, but the approach
is blocked. The photograph shows stairs at the left and a fenced, raised yard. Recutting the wall supplies
neither the stairs nor the street edge.

**Do not roll this out.** On private CPU builds of E09, W08 and E14, with the same trained readers, four buried
stretches became zero. A single E09 column still reached 60 cm. Nothing floated by more than 10 cm.
All five surveyed W08 doors passed both times, at most 10 cm to the sill. The E09 walk stayed blocked
and its gate failed the installed check. The flat control E14 changed 21,260 of 409,788 occupied positions
(packed words, union of both builds), 5.19% against a limit of 2%. Even ignoring tint, 2.06% changed material
or occupancy. The roofs, upper floor heights and upper sheet geometry stayed in place, though paint changed
and the pack changed a few upper cells. All six sign faces in the second build passed the board check.
The next experiment should measure the structures between the walk and the entrance separately.

Valencia has 48 answer sheets from 576 views. The second set of predictions kept the kind and depth of all
623,103 visible cells through shape fitting and marked 39,449 blind cells as guessed. The initial mask cache
took 778 s. The previous pack failed the ground check on all 24 fronts. The new pack meets the walk within 5 cm at 2,983 stations
after 27 end samples lost at party walls. All 49 candidate doors on 19 fronts have a clear approach, with at
most 10 cm to the sill. Five fronts have no eligible door prediction. The skin check found no changes, additions
or losses across 5,924,279 exposed solids. The private landmark pack is 42.70 MB.

With the shop check, all 24 stand and 6,500,734 exposed solids match. Of the 57 approaches chosen on
the new sheets, 7 were clear in the old packed cells. All 57 are clear in the new ones, counting from
the survey foot to the fitted depth. This tests the space in the recess. Street grade can still differ.
Run
`python learn/check_shop.py BEFORE AFTER LABELS/sheets ...` with the same predictions before and after and
the matching label folders, latest last. It folds the labelled and predicted surfaces with their backing.
In the bottom 3.5 m of 13 labelled Valencia walls, extra solid cells beyond the wall line fell from 4,697
to 3,188. In labelled glass, extra opaque cells down to the lining fell from 22,526 to 21,908. Those
counts overlap. Folding the raw net already gave 22,845 in glass, including returns behind mistaken
surfaces. Fitting shapes gave 22,250, then blind infill gave 22,526. Of previously correct sheet cells the
change lost 3/1,044 signs, 30/12,463 recesses (at least 30 cm deep), no doors, frames or openings. It
also replaced 1,406 labelled metalwork cells with guessed wall behind a screen. These walls informed the
check. The glass count still includes misplaced frames and lining at the wrong depth.

On 22 more ground floors, a single saved reader ran on CPU with at most the bottom 4.8 m of each
sheet. These are six new round-five walls and 16 round-six walls. The comparison leaves out the reader's
training walls, a neighbour of a kept front and a sheet with a slipped view. Across all 35, extra solids
fell from 12,713 to 7,308 ahead of the wall and from 36,732 to 35,605 in glass. Gross losses were
31/6,215 door cells, 57/3,032 sign cells, 30/26,189 recessed cells and no frames or openings. In round
six alone, 54/1,980 sign cells were lost, all in one display with weak agreement at the fitted depth.

Run `python learn/check_display.py RAW SHOP DISPLAYS LABELS/sheets ...` on the same ground-floor answers
before the shop check, after it and with the display fit. Give it the final answers after any structural
fallback. It uses the folded comparison in `check_shop.py`, including on shorter crops from the foot.
It also counts connected pieces at each depth on the finished sheets within each labelled pane at least
four cells wide and high. A split is a piece beyond the first. A step is a change of bottom course
between adjacent glazed columns where the labelled bottom stays level. It requires less than half the
former opaque excess, fewer splits and steps, no increase in panes missed by more than half their area
and no increase in gross losses of any protected kind.

On those 35 walls the display fit reduced extra opaque cells from 35,605 to 16,615. Splits fell from
144 to 117 and sill steps from 63 to 58. The 71 missed panes and seven opaque islands stayed.
Gross losses were unchanged except for recesses, down from 30 to 13. These are folds of the answers.
Only the Valencia walls went through the structural solver.

We kept five Valencia fronts out of the choice of limits. Four have labels. On those four the first
fit reduced opaque cells from 10,028 to 7,527. After revising the backing on the other 31 walls, the
repeat count was 6,671 on the four and 9,944 on the 31 (previously 25,577). The four by themselves
miss the halving target. They also gained 22 wrongly glazed samples. The fifth front went through
the street and door checks only.

For a folder of already painted answers, run `python block.py DIST NEW_SOLIDS --answers FOLDER ID ...` before the usual pack and game checks.
Each `ID-MASS.npz` needs only `kind`, `out` and `colour` from `learn/sheets.py`. Mass numbers refer to the original survey.
A missing mass gets a plain wall. Unknown and background cells inside the outline borrow the nearest wall sample, or
another solid if there is no wall. The solid records both counts. Tints are nearest in OKLab. Distance along the strip
includes the returns, and row zero hangs from the top of the same whole-cell height interval as the building.
Glass and metalwork follow the sheet, with thin returns at changes of depth. By default only the ends of the bottom edge of a rail
get brackets. The backing, returns, brackets and filled samples count as guessed. The normal structural check still applies.

The plain shell behind freestanding railings and round the sides takes the most frequent measured wall tint.

A paint becomes the game tint that looks nearest *as drawn*: by day the game lifts two pale tones on plaster by 39%, which
`answer_cells.DRAWN` counts. A turn of hue counts double and a step of lightness half, so the shades of one wall stay one
hue. Plain nearest in OKLab made E12's two browns salmon and yellow. Over the 24 fronts of December 16, 2026 the middle
turn of hue of paints with any colour (chroma over .03) fell from 15 to 6 degrees, its 90th percentile from 41 to 14, and
pairs of one hue that ended over 30 degrees apart from 86 to 31 of 258. The middle distance rose from .022 to .024, mostly
in lightness.

Near the eye a front is drawn in its exact paints, not in tints. `block.py` gives a solid `paints`, pairs of a tint and a paint (the
square root of each linear channel in ten bits), with a tint of its own for every paint of the front. `pack.mjs` hands them
to the baker, which adds which columns and heights are the front's. The game swaps tint for paint on brick, plaster, wood
and metal up to 1.6 m cells. World light, rubble and farther cells use the tint, which is why it is still chosen with care. A fire escape has one paint for all its bars, so it
competes for a tint by their length: counted once, grey iron was given green or teal. `?paints=0`
draws the tints. The 24 fronts take .67 MB in `landmarks.bin` and 2.3 MB on the GPU.

This holds in both looks. Until December 17, 2026 `bay_wall_field` gave the paints to Style C alone, so every `--neutral` picture,
the kind paints are judged by, was drawn in tints. A tint of its own for every paint sets near-equal greys far apart: on W08 half of the
like pairs, and 134 of 210 grey shapes got a tint with a colour. That was most of the pastel patchwork on trim.

`python learn/check_paints.py SHEETS GAME` looks up every seen cell of the sheets in the bundle the game loads and fails when a
paint is farther than .005 in OKLab from its sheet. With tints alone 352,213 of 355,380 cells were, E12's wall by .091. With own paints none is
and the farthest is .002. It reads the stored paint. Light, weathering and joints still change it in the picture.

`python learn/check_drawn.py SHEETS SHOTS` asks the picture instead. It finds each wall, trim and frame in pictures named by their front
(`E12-….png`) and fails where the front's tints explain the sunlit colours better than its paints. Of the pictures drawn before the
fix it passes the 11 in Style C and fails all 22 neutral ones.

For predicted depths, add `--bearing` to keep the slab under the first row of panes, return stepped glazing up to
50 cm towards a jamb and fit an inner wall to the deepest cut on each storey. Side returns have continuous backing,
with a cap behind glass at the end. Behind panes the spaced ties would show as bright and dark stripes.
A plain dark wall spans each display, set back 40 cm on these fronts. Where the glass steps deeper the lining
stays behind it. A trial with a 1.2 m setback across the whole shop left loose cells on nine fronts.
Lintels above openings and ties at the tops of walls carry the floors above. Metalwork gets an extra cell behind
it and a continuous bottom bracket. At recesses at least 2.2 m wide the fitter adds 20 cm piers at the ends and
middle. These can occupy guessed air in a recess. Where the bottom two metres are open the piers stay behind
the measured cut. The report counts guessed lining (`returns`), piers in recesses (`posts`), concrete backing
(`concrete`) and glazing edges (`glass_edges`) for each mass. Omit the flag for the raw control.

To check the inverse, run `python learn/answer_cells.py HAND_SOLIDS/*.json` with the survey and hand readings used
for that build. It compares position and packed kind for the outermost solid at each occupied strip sample, then again
for every occupied input cell. The second comparison also counts unseen layers that the sheet cannot store.

For a volume, use `--volumes FOLDER` instead. Each `ID.npz` has three arrays in the order `solid.solid(front=(xyz, kinds, sources))`
takes them. Supply unique survey cell indices `xyz` (before subtracting sea level, int32 N × 3, x, y, z), packed `kinds` (int32 N, material plus tint shifted
left eight bits, or zero to clear a cell) and `sources` (uint8 N, seen 1, repeated 2, guessed 3). Several layers may lie on
one ray. Unspecified cells keep the survey shell and interior. `learn/answer_cells.py` supplies `packed(kind, colour)` for
both routes. Neither route reads photographs or the hand reader's marks.

### Many views to world cells

`mv/` is the route without a strip: photographs of any day to 10 cm cells in the world that are full, known empty, or unknown. `mv/volume.py` says what a volume file holds, and it is the only way in: it refuses reserved photographs. The result is evidence for an answer in whole shapes, not cells to install: put into the game as it is, it shows loose chunks and holes.

```sh
cd engine/bay/recon/mv
python bundle.py E01 all            # one solve of every camera of a front, tied to the learning half of the lidar
python pairs.py pano E01            # level pairs of the 2023 drive; `more` pairs other days with it and with each other
python mvs.py cut all E01           # the same photographs for COLMAP's patch matching
# on a GPU machine: ../learn/exp1/gpu_stereo.py PACK OUT CONFIG WEIGHTS, gpu_masks.py OUT FOLDER ..., gpu_mvs.py WORK ID
python settle.py rest E01 all       # what the cameras still miss by, from the GPU's shifts
python fusion.py E01 all            # the volume; runs are stereo, pano, all, mvs, all+mvs
python judge.py E01 pano all        # held-out lidar: depth, coverage, false surface, the shopfront storey apart
python late.py E01 all              # the trained reader with the volume's confident cells laid over it
python draw.py E01 all .4           # pictures from the judging cameras, and plans
python test_mv.py
```

The stereo is WAFT-Stereo (exp1's choice), the patch matching COLMAP through `pycolmap-cuda12` 4.2.1 (BSD-3), the masks UperNet (MIT). Neither COLMAP nor `sweep.py` (planes swept on the CPU, for when no GPU is free) is a standing dependency.

**What it gave, December 16, 2026**, on the half of the lidar no program built from. `Flat` is exp1's stereo laid on the wall line (E01 and W03 only). `Any cell` is the share of returns with a cell the photographs gave within 10 cm, an unanswered place counting as a miss; it is kind to the volumes, which may hold several depths. `Outermost` compares the first surface from the street where both routes answer.

| | any cell: flat | same depth, no strip | new pairs, drive alone | + other days | + COLMAP | outermost: flat | + other days |
|---|---|---|---|---|---|---|---|
| E01 all | .41 | .39 | .43 | .49 | .52 | .50 | .51 |
| E01 shopfront storey (88 returns where both answer) | .09 | .10 | .27 | .30 | .29 | .20 | .41 |
| W03 all | .40 | .42 | .60 | .62 | .66 | .50 | .43 |
| W03 shopfront storey | .28 | .38 | .62 | .67 | .70 | .35 | .20 |

Dropping the strip gains nothing by itself on the same depth. New pairs with longer baselines find more of the building, and other days' photographs add .06 on E01 and .02 or less elsewhere. The route does not beat the flat one at placing the first surface: a tie on E01, worse on W03. 7 to 13% of the cells beside a return stand more than 30 cm in front of it, 30% on W03's shopfront storey. W05 gives .44 (.52 with COLMAP), E12 .61 (.64); on W08 (.14) trees hide the upper floors and it knows little there.

**Added late to the trained reader** (`late.py`, nothing retrained, other days' photographs in), returns within 10 cm: W03 .39 to .46, cornices .13 to .56; E01 .45 to .46, cornices .28 to .37; W08 .53 to .55. Most of that is cells kept before the wall. The reader's own surface hardly improves by it: W03 .41, E01 .45. Openings do not gain, and W03's shopfront storey falls from .36 to .25.

Seen beside the withheld photographs: turrets, bay sides, cornices, hanging signs and W05's entries, more than a metre deep, stand as shapes. The fire escapes of W03 and W05 are missing, E01's hood is a stub, its doorways and right shop are not recessed, and a street pole and a banner are taken for the building.

## Advertising placements

A billboard, poster frame, shelter panel, hoarding or screen is kept as a place whose picture can change (owner, December 16, 2026). Each area has one list of them, in this form: The frame and its supports become cells. The face carries no cells and no artwork.

```
{"version": 1, "placements": [{
  "id": "ad-7k2m9q",                       minted once, then kept
  "kind": "billboard" | "wall" | "poster" | "shelter" | "hoarding" | "digital" | "kiosk",
  "mount": "facade" | "roof" | "freestanding" | "shelter",
  "host": "way/123" | null,                the building or structure it is fixed to
  "face": {"centre": [x, y, z], "turn": degrees clockwise from north, "tilt": degrees up, "size": [wide, tall]},
  "frame": {"border": metres, "deep": metres, "posts": [[x, y0, y1, z], ...]},
  "light": "none" | "front" | "back" | "led",
  "source": "seen" | "guessed",            per the table above; a guessed one is never counted as real
  "evidence": [{"image": id, "taken": ms, "corners": [[u, v] x 4]}],
  "error_cm": how far apart the views put its corners,
  "state": "standing" | "gone"}]}
```

Metres and axes are those of `world.py`, heights in NAVD88. The page takes the city's 1 m off when it hangs them (`onCityDatum` in `engine/page/placements.ts`). `turn` is where the face looks. A rebuild matches what it finds to the list by place, bearing and size, and keeps the old `id`. An unmatched entry is marked `gone` and its `id` is never used again. A shop's own name sign, a street sign and a mural are not placements. They are part of the building, and live in a list of their own (next section).

## Shop names

Lettering is too fine for 10 cm cells, but the wall sheets hold it at 1.25 cm a pixel in up to twelve views. `learn/signs.py` takes every area
of 12 or more touching `sign` cells, makes the cells one flat board in the sign's own colour, and hangs the face the views agree on 1.2 cm in
front of it. `learn/street.py` does this after painting, so a street built with the command above has its names and needs no switch.
Until a picture has loaded, and if it never does, the board's own cells show. `photograph.mjs` takes no picture while a face in view is still
waiting (`sign pictures`), and fails when its host refuses a file the build has.

A name is architecture (`release/v1-vision.md`, "Advertising placements"), so nothing may replace it. The list is a `names.json` in the folder `names` of the
new street, with one picture a name beside it. It is never in the list of placements:

```
{"version": 1, "names": [{...a placement's fields, with
  "kind": "name", "mount": "facade", "frame": empty, "light": "none",
  "picture": "w00-0-7-51.jpg",            the file beside the list. The name comes from the place, never from what it says
  "cut": true,                            only for letters straight on glass: a png, drawn only where it is solid
  "evidence": [...],                      the sharpest view first
  "wall", "cells", "area", "out", "out_by", "agree", "edges", "crisp", "hidden"      how it was measured
 }], "refused": [{"wall": "W00-0", "cells": [top, left, bottom, right], "why": "..."}]}
```

`pack.mjs` copies names and pictures to `dist/sf/names/` without the refusals, and puts `names` into the realm. `mountPlacements` hangs both lists
by the same code, and keeps them apart: each list refuses the other's kind, and a name is in `Placements.names`, never in `records` or
`realm.signs`, which is what lists and swaps advertising. A name lays no cells. Up to 48 are drawn at once (20 on a phone), counted apart from
advertising. `?names=0` leaves them out. `node engine/test/names.mjs` checks all this without a GPU.

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python; export VW_RECON=~/.village/engine/bay/recon-1867/valencia
$P learn/signs.py ANSWERS SHEETS MASKS NEW_FOLDER          # the names alone, over a copy of painted answers, about 75 s
$P learn/check_names.py NEW_FOLDER NEW_FOLDER/game SHEETS MASKS    # in the pack the game loads, about 30 s
```

- **Where a sign stands** comes from the lidar where it has returns there. Elsewhere the views say it: at a wrong depth every view is off by its own angle.
- **What is refused stays a plain board, with its reason in the list.** Reasons are: half of the views print something else than the other half, every
  view is a smear, only one view shows it, next to nothing is printed on it, it stands on the party wall (the neighbour's sign seen past the corner), or
  what the views agree on stands more than 25 cm off the wall.
- **No letters are read or made up.** A face is only what its views show, with the light evened. A pole, a wire or a person is in another place in every view and drops out.
- **On a window.** Light letters straight on glass are cut out (`letters`) and need no board: the pane stays and they hang before it. Any other
  face where 60% of the cells round it are glass gets its board in the pane's colour, so no second colour frames the print, and a dark pane's print
  is cut out (`only_print`) where none of it would be left behind. Otherwise the face stays the rectangle its edges gave.
- **A face ends where its board does.** After the cells are built, `signs.seat` tries each face against them every 2.5 cm. The line along its worst
  side goes, until no edge and hardly anything inside is off its board or has cells before it: the pavement takes a board's foot, a neighbour or a
  sloping roof an end column. A face that would keep less than 70% is refused.
- **The check** asks that every sign area has a face or a reason, that all four corners have their board within 12 cm and nothing in front, that the
  board is one depth and one colour, and that the picture agrees with its sharpest view. Any street built before there were names fails it.
  `learn/street.py` runs it after the paint check. 12 cm is what the grid allows: a wall that stands askew steps by a whole cell, and the flat face
  clears every step by 1.2 cm.
- **Pictures are private.** They are photographs (Mapillary, CC BY-SA). They stay in `~/.village`, `~/.cache` and private builds, and `evidence` keeps the credit.
  Reserved photographs cannot get in: `street.read` refuses a sheet that holds one, and the list is looked through again before it is written.

On Valencia 20th to 21st (December 17, 2026) 30 faces hang: 23 on the walls, three of them letters on glass, and seven on five signs square to the
wall. Six are cut back to their boards, two are refused for it (one is a house number whose board an entrance leaf takes), and the check passes.
A flat face on a window still shows a ring of its board round it.

**Signs square to the wall** (`learn/blades.py`) are what one reads walking along the pavement, and most lie in no sign area of the net. A wall sheet
smears them. A point d out of the wall lies d × ray_along / ray_out further along the sheet, so the views of one side of the street are laid on the
plane square to the wall at each column, where they agree on what stands there. A proposal needs views of different slope to agree on upright edges
(.5) by .25 more than on any plane a wall behind could have, 80 cm of height, 40 cm of depth and 2 m of room under it. On Valencia that gives nine,
four of them signs; the others are windows and a banner. So **the program only proposes**, as for advertising: the area's private review,
`$VW_RECON/signs.json`, names the signs (`blades`: wall, column, rows, cells out, and `faces` where one side has its own), and may name one the
program missed. `signs.py` builds each as a plank of cells from the wall out, with the face of each side from that side's views alone, so no text is
mirrored. A side the views do not agree on stays the board's plain colour.

The review's rectangle is drawn by eye and may be several cells too big. In it, with 5 cells round it, GrabCut finds what stands
out from the street, and the straight edges are then looked for within a cell of that. A sign box is thick, so each side's face is
laid on the column, up to 3 cells to its own side, where its views are most alike. `check_names.py` wants each side of such a face's
rim to be mostly the board's colour. A slanted panel, a row of letters beside the board and a board with a light frame have one
or two sides that are not, which it prints for a person to look at; with three it fails, as HUF's board did at twice its sign.

```sh
$P learn/blades.py SHEETS MASKS NEW_FOLDER                 # the proposals, NEW_FOLDER/proposals.png, about 50 s
```

**What nobody can read is held by name.** No measure tried told a smear from a name: the views of two smears agree at .68 and .95 and their
crispness is .57 and .56, above that of good names (.31 to .5). The same review file holds them (`hold`: wall, cells, why), with a view into a window,
a notice with contact details, two too small to read and three names whose print runs past what one flat face can show.

Not done: an awning's edge has no plane of its own here. A face ends where the wall turns, so a board that goes round a corner loses its end.

```sh
python engine/bay/recon/unroll.py ID FRONTAGE.json   # unrolled/ID: the views, about 30 s
python detect.py ID                                  # on a GPU, inside unrolled/: adds detections.json and look-*.seg.png
python engine/bay/recon/parse.py ID                  # parsed/ID.json, ID-overlay.png, ID-beside.png, ID-signs/, about 20 s
python engine/bay/recon/build.py ID.json runs.json   # the file parse.py wrote
python engine/bay/recon/build.py PARSED.json runs.json
```

`detect.py` needs nothing else from here, so a Colab machine gets that file and one folder. No language model takes part, and no length in the code was chosen for one building.

- **Views vote.** A box counts when two views put it at the same place on the wall. A tree, a reflection or a sign that stands off the wall lands somewhere else in each. A sign's distance from the wall is the one at which its views agree.
- **Irregular windows stay irregular.** Sides that nearly line up are made equal. A whole window out of line is left alone, and so is short glass above a panel, which 900 Valencia has.
- **Every mark says where it came from.** `seen`, `repeated` (hidden, copied from its column), or `guessed`. `unseen` lists the parts no view shows. Materials are all plaster for now: nothing here tells brick or wood.
- **Colour** is the middle value of bare wall, or of casings, with each photograph balanced on the grey of its road, then the nearest palette entry. `ID-beside.png` shows the photographs, the built cells and both colours together.
`corners` are pixels of the full-size photograph, from the top left clockwise as seen from in front. `error_cm` is the greatest distance between the places any two of the listed views put the same corner. `frame` may also carry `unmeasured`, a list of its own fields that hold a usual value because nothing showed the real one.

### Finding them

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
"$P" engine/bay/recon/placements.py find      # needs cameras.json, or run solve first in a new area
"$P" engine/bay/recon/placements.py look      # crops of every candidate, in placements/crops
"$P" engine/bay/recon/placements.py guess     # optional: needs torch and transformers, in an environment of its own
"$P" engine/bay/recon/placements.py record    # reads the review file, writes placements.json
"$P" engine/bay/recon/placements.py draw ~/.cache/vw-1867/placements/drawn
"$P" engine/bay/recon/placements.py crops ~/.cache/vw-1867/placements/valencia   # every candidate, filed by what became of it
```

Mapillary's detector outlines signs in each photograph, and outlines whose rays meet become one candidate. The published positions of its map features are not used, because they come from the unsolved poses. The views are then lined up on the sharpest one through what is printed on the face. Their median loses the wires and poles in front, and shows which edge is the face's. Each photograph finds that edge again for itself, and those corners are the evidence.

**A person or a vision model decides what is advertising.** The area's review file (the docstring of `record` shows its form) says what each candidate is. A `hold` there keeps out an advertisement whose drawn face was seen to be wrong. `crops` also writes what the program would propose: Mapillary's detector and CLIP must both say advertising. On Valencia's 209 candidates that found 42 of the 47 advertisements one agent saw, and proposed eight things that are not. Those were three of the city's own speed banners, three shop signs, a mural and nothing at all. It missed a bank's board on a construction hoarding and four banners that were only partly outlined. No second area has been tried.

**Look at every drawn face before using it.** Views can agree on a wrong edge: of the faces drawn on Valencia, six were held back this way. `error_cm` compares the views with each other, not with the survey. On the billboard at 5th and Townsend the corners agree within 7 cm, while the survey's returns along the top front edge lie about 0.3 m in front of the measured face. Nothing has settled which is right.

**A pair of lamp banners often yields one.** Ten faces are recorded on Valencia, of 47 seen. Eight of its nine lamp banners hang beside a twin that is not in the list, and two of those twins never became candidates.

`solve` poses a small area that has no joint fit: the panoramas against each other first, then all of them together onto the survey. The first use was at an open corner with few buildings where the skyline start failed. When a block spans several published `merge_cc` components, `_merge_parts` chains each component onto the already-aligned set by most shared tracks and skips pre-alignment when fewer than three points agree. The solver drops cameras with fewer than three surviving tracks and fits a common scale as well as rotation and translation. A rigid fit alone misplaced the ends of a block by metres. `tighten` then adds what is printed on an accepted face as extra matches. The edges of the face stay out of the fit, so they still test it.

## What is measured so far

- **Published camera positions are wrong here.** Four neighbouring panoramas on the 900 block, each solved alone, moved 2.4 to 3.0 m north and 0.4 to 0.6 m east. At the published poses one building's bays fall on its neighbour's windows.
- **The skyline pose is a start, not an answer.** Four starts for one panorama end within 0.25 m of each other. Lidar then falls on the street-level cornice and bays, but sits about 0.3 m low at the roofline, where the survey misses thin parapet tops.
- **The skyline step carries over.** Two neighbouring panoramas in the Haight and two in the Sunset, each solved alone, agree to 0.6 m and 0.2 m, from published positions 3 to 7 m off. Its colour rule for sky leaks onto pale or blue walls in about 7 of 40 random city panoramas, so a match that ends too far off is refused, and sky should come from a segmentation model before this runs on a whole city.
- **Lidar sees walls.** The street faces of 900 Valencia carry 11 to 13 returns a square metre, mostly on the upper storeys. The returns lie a median 1.3 cm from five straight, parallel lines, which puts both bays 0.90 m deep. The surveyed footprint is 0.4 to 1.0 m outside the real wall.
- **Panoramas come at 7680 × 3840.** Mapillary's 2048 px copies lose trim, signs and parapet shape.
- **Windows read from photographs are close, not yet within 10 cm everywhere.** On 900 Valencia, the front the parser was built on, 28 of 30 clearly visible upper windows are found. None of the 36 drawn is invented, but only 29 overlap their label well. Against labels made before any detector ran, the found windows' edges are off by a median 4 cm; 86% are within 10 cm and the worst is 48 cm. The worst are on the bays' side faces and behind the street trees.
- **Painted panels look like windows to the detector.** Their tone varies by 3 to 5 of 255 across the box, where windows vary by 18 or more, so `parse.py` drops flat ones. Panels on a bay's slanted sides still get through.
- **10 cm cells and the shared palette are enough for the architecture.** The same front parsed by hand and built by `build.py` keeps its storeys, bays, turret, sashes, transoms and scrolled parapet in the game. Lettering is too fine for cells and belongs to the engine's boards.
- **Colour is measured against white trim, not read off the photograph.** The wall of 900 Valencia divided by its own trim lands within ΔE 2 of a palette entry. Chosen by eye it came out lavender.
- **Most of the city has sharp photographs.** Of 900 panoramas drawn at random from the 29,177 held, 54% are 7680 px wide and 83% are 5000 px or more.

## Valencia cameras

Run from the repository root with the Valencia inputs in `world.ROOT` (called `$D` below). This solve uses the October 2023 panorama drive in `$D/images.json`, its `$D/orig/<id>.jpg` files and `$D/lidar/wide.npz`. The additional northern strip covers the first 20 cameras. Keep the same inputs while reusing `$D/camera-cache/`. Use a fresh area directory for changed inputs.

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
D=~/.village/engine/bay/recon-1867/valencia
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
# Fetch once. The original wide crop starts 64 m into the drive.
"$P" engine/bay/recon/lidar_points.py 550885 551030 4179340 4179460 "$D/lidar/camera-north.npz"
"$P" engine/bay/recon/cameras.py prepare
"$P" engine/bay/recon/cameras.py solve
"$P" engine/bay/recon/cameras.py targets
# On the acquisition host, skip the next line if heldout/ is already populated.
"$P" ~/.cache/vw-1867/fetch_orig.py "$D/heldout" "$D/camera-cache/targets.txt"
"$P" engine/bay/recon/cameras.py register
"$P" engine/bay/recon/check_cameras.py --perspective --overlays
```

The skyline start interpolates corrections from 25 photographs, splitting at jumps in the published trajectory. Away from the sampled stretch it extends the nearest correction. The solver matches panorama features and follows corners across side views. It first adjusts all the camera poses and points together, then fits local lidar planes on the ground, walls and roofs. A final adjustment reduces wall errors in points triangulated again from the photos. It lets corrections change gradually along the street.

`$D/cameras.json` holds world centres in metres and world-to-camera rotations. For panoramas, `sigma_cm` estimates local scatter from the 68th percentile of nearby training wall distances. A value of 100 flags little or no survey support, where fewer than ten nearby wall points were available. The perspective step matches each image to the fixed panoramas and fits its pose, focal length and two radial coefficients. In `$D/cameras_heldout.json`, `K` uses original pixels and `distortion` follows OpenCV order `[k1,k2,0,0,0]`. Here `sigma_cm` converts median inlier reprojection scatter to scene units using feature depths. Neither estimate bounds absolute position error.

### Additional perspective views

Use the same area, original drive and feature cache as above. Start from an explicit list of perspective IDs in `$D/images.json`, with all reservations removed before fetching originals to `$D/orig_more/<id>.jpg`. The commands check IDs against both the reserved list and the shot groups in `$VW_RECON/reserved.json`. They leave the judging cameras and the panoramic solution alone.

```sh
export VW_RECON="$D"
# Pass approved IDs as positional arguments. Use the evidence Python with detect.py's cached weights.
HF_HUB_OFFLINE=1 "$EVIDENCE_PYTHON" engine/bay/recon/more_masks.py cpu "$@"
"$P" engine/bay/recon/more_views.py "$D/start.json" 2 "$@"
"$P" engine/bay/recon/more_settle.py "$D/start.json" "$D/settled"
"$P" engine/bay/recon/test_more_views.py
```

The native-size `masks_more/<id>.png` uses 255 to exclude a pixel and 0 to keep it. UperNet runs at two exposures and a line detector looks for wires across sky. Check thin poles, wires and street shelters by eye. Registration uses earlier non-reserved solutions where available and otherwise triangulates matches in the fixed drive. Any compatible starting file can go through the final step. For the opposite lane, try `--by-angle` to choose references separately for each patch, or `--dense` to increase sampling and require agreement from three panoramas. Use a separate output folder for each run.

The final step matches tangent patches on the learning half of the lidar, then adjusts pose, focal length and two radial coefficients. One third of metre boxes stay out of the adjustment. In `$D/poses.json`, `raw_cm`, `sigma_cm` and `p90_cm` are the median before, median after and 90th percentile after on those boxes, measured as pixel displacement times range divided by focal length. `sensitivity_cm` estimates how far the centre could move under small image and lens errors. Reject a weak solve even when its wall error looks good. Cross-check depth locally before fusing.

The private `$VW_RECON/cameras_more.json` combines accepted records in the perspective format above. Use only the listed IDs after checking reservations again. Before checking pixel bounds, require positive camera depth and squared undistorted radius below `max_r2` when present. It is the first positive zero of the radial derivative in squared-radius coordinates. Beyond it, a ray from outside the view can land inside the image.

### What the camera check covers

The fit reserves whole tracks and excludes training features within eight pixels of their observations. The check uses the published geometry with trajectory jumps repaired to discard gross mismatches and low parallax. It triangulates the first and last rays of each retained track and measures both projections at 7680 × 3840. For wall distances it uses all rays and the same local plane in each comparison. Before the last adjustment, a track must land above street level and within 75 cm of a return on a nearly vertical patch. The 12 nearest returns must span the patch with less than 4 cm thickness by standard deviation. This tests distance perpendicular to walls. A shift along a flat wall can still move a window or corner.

The default check applies the overall limits. `--candidate published` and `--candidate skyline` test the two starts. `--strict` also requires every 20 m section to meet both wall limits. See `$D/camera-check.json` for counts and all three results by section, and `$D/overlays/` for six native-pixel crops with red survey returns. A crop includes returns from behind the visible surface.

The Valencia run measured 5,594 reserved tracks, including 693 points with wall support. The pixel limits are 1.5 and 4. The wall limits are 5 and 15 cm.

| Poses | Median px | 90th percentile px | Median wall cm | 90th percentile wall cm |
| --- | ---: | ---: | ---: | ---: |
| Published | 1.43 | 3.70 | 122.61 | 161.27 |
| Interpolated skyline | 2.22 | 7.89 | 20.03 | 91.61 |
| Joint fit | 1.09 | 2.78 | 3.45 | 11.36 |

The joint fit passes overall. **It misses the section target.** Of 26 sections, 16 meet both wall limits, nine miss and one at z 70620 has no qualifying wall points. The worst median is 6.75 cm at z 71020. The worst 90th percentile is 19.92 cm at z 70800. The final section has only one point. In the six crops the survey follows the bays and street cornices. Some east-side returns sit above the roof edge and west-side returns stop below thin eaves.

The fixed solution registered all 141 October 2023 SONY images and 57 of 94 December 2019 iPhone candidates. The median of the per-image inlier errors was 1.63 and 4.62 pixels respectively. These describe the fit on each perspective image. Only the panorama results above use reserved tracks.

Use `--crosswalks` to compare road paint in 13 frames against survey intensity at two intersections. Intensity stays out of the fit. On a 6 cm grid the best match for frames 67 and 68 was 30 cm north of the solved pose. Changing shadows, road markings and panorama stitching can affect the match. Treat this as a warning about along-street accuracy. The wall check alone cannot establish that every corner lands within one cell.

## Photographing the game

`photograph.mjs` serves a pinned SF release on `127.0.0.1` (`--dist`, default `~/.cache/vw-1867/dist-base`, read-only), hides the HUD, held tools, traffic and people, disables TAA/jitter and sparse-vis approximation (`scale=1`, `taa=0`, `roll=0`, `sparseVis=false`), applies optional `runs`/`rows` cell tables via `engine.world.edit` (sorted by `(y, z, x0)`, waiting for `editSeq` and verifying every cell via `engine.kind`), and writes one PNG and one JSON sidecar per shot matching `world.View`'s pinhole convention. When the engine supports the requested `(w, h, f)` natively (inverting `fov.ts`'s wide-aspect cap above 16:9), it saves 1:1 native pixels (`projection.mode = "native"`); otherwise it renders wider and resamples with separable Lanczos-3 (`projection.mode = "resampled"`). Pass `--depth` to also save `<name>.depth` (little-endian `uint16` decimetre ray ranges, `0` for sky) and `<name>.cells.bin` (`int32[4]` `[x, y, z, kind]` first-hit cells from `vis0Texture`/`vis1Texture`).

```sh
node engine/bay/recon/photograph.mjs --shots shots.json --out ~/.cache/vw-1867/renders \
  --cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor --hour 14 --depth
node engine/bay/recon/check_photograph.mjs
```

`check_photograph.mjs` proves the projection end-to-end by placing single bright cells across depths and corners for four cameras (different headings, pitches, focal lengths, native and resampled), checking every marker within `1.5 px` of `world.View.project` (measured `0.20–0.44 px`), verifying `--depth`/`.cells.bin` hits, and confirming a 1-cell (`0.1 m`) camera shift fails the bar.

`photograph.mjs` reports cleared cells that the city fills again (a shop's interior, for example) as `intruders`. A wrong solid cell still fails.

### Drawing on Colab

`colab_draw.py` takes the same pictures on a Colab GPU, so this PC's stays free:

```sh
python colab_draw.py DIST SHOTS OUT --against PICTURES     # SHOTS: a folder of photograph.mjs shot files
python colab_draw.py DIST SHOTS OUT --repeat               # can two pictures of one camera be trusted to be the same?
```

It starts a session (an L4, else an A100), installs the Chromium that Playwright 1.65.0 brings, sends part of the build, opens a browser for each shot file, fetches the pictures and stops the session, also after an error. `--against` prints how far each picture is from one of the same name. Files go through the Colab command line only. That command hangs now and then, so each call has a limit and is repeated. `--keep-moving` is for pictures to look at, never to score: one that still shimmers after two tries is kept and named, instead of ending its whole file. `--neutral` (`RECON_STYLE=default` for `photograph.mjs`) leaves out the game's Style C, so that the paints can be held against a photograph.

- **The GPU.** Colab's machine has NVIDIA's graphics driver but no file that tells Vulkan so. The script writes one, naming `libEGL_nvidia.so.0`; the usual `libGLX_nvidia.so.0` needs an X server. Chromium also needs `--disable-vulkan-surface`, or it falls back to a software adapter. A fresh browser answers its first `requestAdapter` with null and later ones with the card, so a blank page asks first. The adapter is read again from the device that drew each picture (`adapter` in the JSON), and a software one is an error.
- **The files.** A build is 13 GB. The machine gets the list of all its paths and the files every page needs. What a page asks for in vain is sent, and that shot is drawn again: a picture is never kept if anything was missing. What was asked is remembered by 200 m square in `~/.cache/vw-1867-staging/colab-draw/needs.json`, so the next run there starts complete.

**Measured December 17, 2026** on an L4 (a T4 will not do: on the one tried the same day the bounced light was still compiling after 7.5 minutes, so no picture settled), 15 cameras on Valencia, against the pictures this PC drew from the same build. A picture took about 22 s with its browser, before it waited for the light. The files for 14 of the cameras came to 517 MB packed. Finding them out took seven rounds and 20 minutes; a first picture whose files were known took under 3 minutes on a machine that was already set up. The fifteenth camera still missed two files. **That build's pictures do not repeat.** `--repeat` ran in full on an L4 that day and failed, 8 of 12 pairs: a view came out in fixed states, alike to .3 of 255 within a state and 1.4 to 6.6 apart between them. The next part says why for the 6.6. Until `--repeat` passes, do not score light or colour on these pictures.

**When a picture is taken.** Until December 17, 2026 `photograph.mjs` took it as soon as the page had its sectors (`seen.whole`), and two fresh browsers differed by up to 31 of 255. The page is then still behind its loading cover:

- It draws four times a second there, and the sun's maps come eight tiles a draw. About 2,000 of them were missing, and what has no tile yet is lit wrongly. That is why W03's pavement went from sun to shade while one page was left alone.
- The bounced light was still being compiled. It came 25 to 40 s later, then took about 100 draws to fill in. The contact shade and the lamp posts were late too.
- `engine.frames` counts screen refreshes, drawn or not, so "8 frames" could be no new draw at all.

Now a first picture and one after another camera wait for the same things, all read from the page: the boot gate dismissed, no sector, far tile, shader or sun tile outstanding (tiles whose box moved included), the bounced light running, then 240 draws in which none of that changed. `shader_warm=0` skips compiling every variant of the game first. Two things never stop, so they are dealt with: the clouds (and their image in glass) are held at one moment, and the bounced light's noise (.3 to .45 of 255 between draws) is averaged over 24 pictures. The two halves of those must agree, else the shot fails and prints the page's state. A PNG is therefore a mean and not one frame. Water and cloth are not held: a view of either blurs or fails. `settled` in the JSON has what was read.

`colab_draw.py DIST SHOTS OUT --repeat` is the check. It draws each shot in three fresh browsers and once after another camera in the same page, and fails when two differ by a mean over .5 of 255 or in over .1% of pixels by over 16. Run over pictures the old waits took in fresh browsers it fails: shaded W03 was 31.6, 9.3 and 25.7 apart, sunlit E12 7.1, 7.1 and .03. With the new ones E12 alone and E12 after W03 in the same page were .054 apart, .008% over 16. The whole check has not passed yet, and has not been run on a build with the cure below. It may be refused there: the newer E12 shimmers, .05% to .08% of its pixels over 16 between two halves under a limit of .05%.

That run had its machine ready after 227 s (525 MB sent), and stopped its session after the failure. A page's first picture takes about 45 s once its boot gate has gone, later ones in the same page about 20 s, so put several cameras in one file.

**Two pictures of one camera, 6.6 of 255 apart (December 17, 2026).** The cause was in the game and not in the camera tool. The world is held in levels of ever coarser cells. The far model draws over the coarse ones (`farFrom` and up, level 5 here), so their columns are left empty where its list covers the ground, but only if the list has come by the time a column is asked for. The light grids read levels 5 and 7. On a page that loaded slowly they found the city there, on a fast one nothing, so the two outer grids were empty, more sky came in, and the street was brighter. Nothing corrects it later, because an empty column counts as made. The picture with the city in its light is the right one. In one page of the build of December 16, 22:39, making those columns again gives the first picture (.25 of 255 from it) and leaving them out gives the second (.25 from it).

Since `0087d45bd` (December 16, 23:30) the light grids read level 4 at most and always below `farFrom`. A build made before that has the fault, whatever the camera tool does. With it, on an L4, the two loads were .13 of 255 apart at E12 (.03% over 16) and .36 at W03 (.007%), and every voxel of the grids was the same. The sun's maps at levels 4 to 8 still go through the coarse columns and still differ between the two loads (4.5% of the texels of level 4, 10% to 76% above it). That does not show from E12 or W03; a view over far ground has not been tried.

`--repeat` no longer waits for chance: of the three fresh browsers one is made to look like a slow load and one like a fast one (`far_columns` in the shot file, `made` or `skipped`; `loadAs` in `photograph.mjs`).

Pictures made before this, on this PC too, can be unsettled: its W03 was 38 of 255 from the settled one and its E12 17. Use those for shape and not for light or colour.

### The ground floor

Upstairs, windows repeat and share a sill. At street level nothing does: a door stands back in its entry, reaches the pavement, and has no name a detector reliably gives it. So the ground floor is read by itself.

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
"$P" engine/bay/recon/groundfloor.py look ID                 # ground/ID: the front on 24 planes, about 2 min
python groundfloor.py find ID                                # on a GPU, inside ground/: adds detections.json, 1 to 3 min
"$P" engine/bay/recon/groundfloor.py read ID                 # ground/ID.json, about 10 s
"$P" engine/bay/recon/groundfloor.py onto PARSED.json GROUND.json OUT.json   # the parsed front with this ground floor
"$P" engine/bay/recon/check_parsed.py OUT.json FRONT.json
```

- **Depth.** The photographs are laid on planes from the wall to 2.55 m behind it and 5 m before it. A thing is sharp, and the views agree on it, only on its own plane. That gives an entry its depth.
- **Doors.** There are two kinds of evidence, and they add up: a box called a door that reaches the pavement on its own plane, and a part of the front as wide as a door where the views agree behind the wall and not on it. Glass with the wall's colour running on under it is a window.
- **Height.** A door stands on the pavement from the survey, at that door, or up to 30 cm over it where the photographs show a step. It never takes a window's sill.
- **What stands in front** is listed in `fixed` (awnings, projecting signs) and `standing` (poles, trees, shelters), each with its place, size and distance from the wall. `unseen` is the wall nobody photographed. None of these become cells here.
- `measured` is each opening as the photographs put it, before anything is rounded.

What it misses: a door behind a shelter or a folding gate, and a door whose glass shows only what it reflects. `check_parsed.py` warns when a front has more addresses than doors.

### The game beside the photograph

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
O=~/.cache/vw-1867/beside/try
"$P" engine/bay/recon/beside.py views 50980,26,70838 "$O" --metres 16 --count 6 --from both
node engine/bay/recon/photograph.mjs --depth --shots "$O/shots.json" --out "$O/game" --cells front.json
"$P" engine/bay/recon/beside.py sheet "$O"
"$P" engine/bay/recon/beside.py score "$O" 509700,150,708260,509950,400,708520
```

`agree` is the share of picture tiles whose edges best match the photograph within 15 cm of where they are. `shared_up_cm` and `shared_across_cm` say how far, and which way, the photograph lies from the game when many tiles give the same answer. `share` is how many do. Trees, cars and reflections keep `agree` well under 1, so compare fronts with each other and not with 1.

Measured on 900 Valencia from five panoramas and one held-out photograph:

| Front | `agree` | Shared shift |
| --- | ---: | --- |
| The generated building | 0.4% | none (3% of tiles) |
| Parsed by hand at the skyline poses | 0.4% | 52 cm down |
| The same, lowered by 50 cm | 19.9% | 3 cm down |

The hand parse was measured before the cameras were solved. Every one of the six views found the error alone (49 to 60 cm), and the survey's highest return agrees with the lowered parapet.

## Fronts from lidar

`fronts.py` finds every building front on both sides of a street between two cross streets, from lidar returns alone. It uses no photograph, no learned model and no number about any one building.

```sh
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/fronts.py "VALENCIA ST" "20TH ST" "21ST ST" --survey <survey tile>.zip
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_fronts.py
```

The survey tile supplies footprints, street lines and addresses. They say which building is which and how far out to look; they do not place the wall. The run writes one JSON file and one plan picture per front into the area's `fronts` folder, with an index, in about 45 seconds for the block. Ids count from the first cross street, `E` and `W` by side.

- **What counts as wall.** Returns at four or more half-metre heights on one thin line in plan. A bay must also have open air in front of it, and a depth that many returns pass through is not a wall. The test removes these guards and checks that its tree is then taken for wall.
- **What a file holds.** The `build.py` form, plus `parts` (returns, residual, confidence and `measured` or `assumed` for each face), `bays`, `arcs`, `heldout` errors, the plan `outline` and a 0.5 m `roof` grid. Masses marked `slab` close the underside and top of bays. They come last and are not walls, so skip them when unrolling photographs.
- **What is assumed.** The ground floor has few returns, so it takes the main wall's line. Sides and back come from the footprint, unless the side faces open air and lidar saw it.
- **How the error is measured.** The shape is fitted to a random half of the returns and measured on the other half. The shipped shape uses all of them. If only the full survey has enough returns, the front is saved with `heldout.error` and no score. A narrow peak more than a storey above the highest sustained roof is ignored so a taller neighbour cannot raise the entire strip.

On the Valencia block it finds 24 fronts. Bays on 900 Valencia come out 0.90 and 0.91 m deep and the turret's radius 1.73 m. The aim was a median under 4 cm and a 90th percentile under 12 cm along 90% of the street. It is **not met**: about a third of the length has the median and just under half the 90th percentile. Window reveals and trim are real relief that one line per storey range cannot follow, and the narrow houses on the east side have too few wall returns. Known gaps: upper storeys set back from the street are not separate masses, and a front hidden by trees rests on little evidence.

## Put a frontage in a private city build

Use a fresh `--fast` SF build from this checkout. Keep all inputs, outputs and pictures under `~/.village` or `~/.cache`. Put one solid JSON per building in an otherwise empty folder. The survey supplies `verts` in world cells. The roof and each upper floor take absolute NAVD88 elevations in metres, in ascending order. The solid file uses the sea-relative game frame.

```sh
python engine/bay/recon/solid.py "$front" "$survey" "$solids/one.json" --roof "$roof" --floors "$second" "$third"
node engine/core/build.mjs --fast
node engine/bay/recon/pack.mjs "$solids" "$fast_dist" - --diagnose
node engine/bay/recon/pack.mjs "$solids" "$fast_dist" "$new_private_folder"
node engine/bay/recon/pack.mjs "$solids" "$fast_dist" "$new_private_folder" --check-skin
ENGINE_TURN_WAIT=6000 node engine/bay/recon/check_pack.mjs "$solids" "$new_private_folder"
```

`block.py` writes the first step's files for a whole area, with nothing typed in:

```sh
VW_RECON=<area> python engine/bay/recon/block.py "$fast_dist" "$solids"
```

It takes the lot from the release building that a front's outline covers (at least 80% both ways), the roof from the lidar within 9 m of the street wall, and the storeys from the height between. Where one wall runs from pavement to roof, the shop reading leaves the parsed windows above its highest opening in place. The roof is one level, even where the back is lower. A front without a reading stands in plain grey.

Sill and lintel courses keep the material and tint of the reading. Only the backs of sashes, blinds and entry jambs get extra wall thickness. The plain side wall covers the edges of the floor and roof slabs. A flared entry can take a post one sheet back on either side, leaving the full width of the door clear. The solid's `doorways` list gives columns `[x, z, bottom, top]` through the entrance, top exclusive. Both footings and ties must leave the air there clear. The frame behind the shop and the slabs under projecting bays are measured from the street wall. The survey origin can be metres out in the street. The solid keeps the reading in `runs`, the rooms and outer shell in `guessed` and optional wall backing in `supports`. Regenerate old solids before packing them. Trim stops at the ends of the mass.

Neighbours' surveyed outlines overlap by slivers. The release has already given each such column to one building, and it stays there. The bake refuses a building that loses a twentieth of its plan that way, or any of its side wall's full depth. Ground may climb up to 6 m behind the pavement, but may not bury a quarter of the building.

The baker floods from outside the seated building through air and glass. Even oblique views through several windows keep the original material and tint. A neighbouring building may cover part of a party wall. If that neighbour also changes, the baker verifies the cover in its final 10 cm bricks. No building borrows support from next door.

Shop interiors can have concrete posts, 20 cm square on 60 cm centres, from the ground slab to the first floor behind the deepest part of the opening. The baker tries to move each exposed pair behind the nearest two opaque columns within the span of glass. Where there is no such pier, it tries omitting the post. A move must keep the building standing and buried joints covered. The finish follows the next room wall within six metres, with dark grey as fallback. Short wooden feet can support recessed trim. Matching plaster or wood can continue one cell round a diagonal corner. The check derives these permitted finishes from the input, including their tint and height. A gap in a foot, stray tie or change to an exposed finish rejects the pack.

`--check-skin` repeats the comparison against 10 cm bricks decoded from the installed bundle. The pavement line counts distinct guessed opaque cells visible through glass, with the number of concrete post cells among them and the number of posts still without full cover. It includes ordinary interior walls and floors. Three sample views sit 1.7 m above the shop base, 6 m outside the box at quarter points along the front. Each ray aims through a street-facing glass cell centre and stops at the first opaque hit. This sample is diagnostic. The full flood still rejects unexplained changes. Regenerate solids to include `frontGuesses`, the sorted indices of guessed runs. Without those indices the count only includes the guessed shell and baker changes.

To check an older build, use its original fast build and freshly regenerated solids with matching placements. `--diagnose` reports every building without writing a pack. It lists the load and capacity in cells at each overloaded join.

The native baker follows the game's load paths. It can strengthen a buried joint or leave a gap in the core to transfer a load off a pane or jamb. It can restore a joint if the gap leaves glass beyond its span. All changes together must touch less than 1% of the building. Each `<id>.guessed.json` lists the changed offsets, including gaps, in the order `x + nx * (z + nz * y)` relative to the landmark origin. Any loose cell rejects the bake.

The front wins over guessed side and rear walls, partitions and slabs. The baker trims buried cells and party walls and verifies the fine cells after encoding. The command copies the build into `dist/`, installs five landmark levels, removes the old shop entry and replaces the matching skyline faces. For an axis-aligned landmark with `FLAG_REPLACES_LOT`, the 10 cm ownership grid spans the exact survey bounds. A matching loaded pack hides the generated building while its outline still guides the kerb. The last command checks doorway clearance, retained front colours and panes against the input, then checks every packed cell and the air above grade inside the plan through the game.

This route handles a block. Every core holds the bundle, capped at 256 landmarks. Overlapping claims, three overlapping landmark boxes, an ambiguous far survey or a tile in the landing cut stop the bake. Large areas need tile-local bricks with shared ownership across seams. Guessed rooms have no furnishings or working shop entrances. Glass colours 242–247 use the upper-window shader, with 242 dark. Use 248–253 for ordinary panes and 254–255 for lit shop glass. Signs need their own board placements.

For the near view, regenerate older solids with `solid.py` or `block.py`. Each solid now carries `walls`, the clockwise edges of each shell as `[x0, z0, x1, z1, base, top]` in world cells, top exclusive. The baker saves the edges relative to the landmark origin, extending the bottom and top intervals to include the footing and parapet. Style C draws intact wall cells on these planes just as it does for generated buildings. The height limits let a projecting bay or turret keep its own bearing above a flat shop. Glass, holes, damage and collision still use the cells. Coarser views can still show steps.

A mass can specify `"finish": "boards"` for its surveyed front, or an array such as `["smooth", "brick", "boards"]` for three successive edges in `front` order. The default is smooth, including the closing walls. This changes only how plaster looks. Keep the measured colour and material in the cells. A solid carries `wallFinishes` in the same order as `walls`, with 0 for the old paint rule, 1 smooth, 2 lapped boards and 3 brick. The packer accepts an older solid without the array as all smooth and rejects unknown fields and bad counts or tags.

The baker records plaster after seating, including returns, recessed cells and trim. Away from a plane the closest wall segment in the same height interval supplies the finish. A gap in the wall or a different building in the same box gets no finish. Use the matching page and core to open a new pack. Existing packs without the section keep the old paint rule. Run `node engine/test/style-c-finish.mjs` to compare the same surfaces with three paints, including views through glass.

For the Valencia block's west camera, run `photograph.mjs --depth` at 1600 × 900 and pass its output directory to `check_steps.py`. It looks for dark seams down plain plaster and repeated crossings of a straight kerb. The street uses the projected kerb point to measure the 1.2 m clearance from the surveyed outline. Rounding that point to a cell centre made strips of asphalt cut into the pavement even before replacement.
