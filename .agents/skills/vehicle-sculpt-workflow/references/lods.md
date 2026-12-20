# From the checked sculpt to the game

## Make five levels of detail

Use copies of the approved master. Keep the master and its hashes untouched.
Agree on the vehicle axes, road height, pivots, moving groups, material roles and
lamp positions before splitting the work. Check the shared loader's current
contract. A coupe's two door pivots and dashboard controls won't fit every car.

Use these Valor starting points to plan the work. Judge the results at the
distance where each version appears. Record actual counts, bytes and draw calls.

| Level | Enter / leave moving away | Approximate triangles | What to preserve |
| --- | --- | ---: | --- |
| L0 | 15 / 18 m | 600–850k | Driver's view, working controls, entry, optics and wheel detail |
| L1 | 30 / 36 m | 150–190k | Close traffic, simplified cabin and wheels, working doors |
| L2 | 65 / 78 m | 38–48k | Glass borders, seats and dark floor, main reflections |
| L3 | 135 / 160 m | 10–15k | Reflective opaque glazing, turning wheels and lamps |
| L4 | 450 / 510 m | 800–1,400 | Recognizable silhouette, open arches, wheels and lights in one draw |

The smaller distance is for approaching. Beyond L4, cull. Group by material
and movement. Keep rolling parts separate from calipers and preserve wheel
travel. Check front and rear lighting on every tier. For L4, a simple body
from measured sections kept the shape better on Valor than reducing a dense
mesh to the same count.

## Check the saved geometry

- Reopen each export, compare its bounds and pivots and exercise its moving
  parts. Repeat clearance checks on simplified moving geometry.
- Compare front, rear, side, overhead and reflection-strip views against the
  master. Inspect the window openings from above for paint reaching across
  the glass. Measure pane coverage and check both face and corner normals.
- On Valor, reducing both walls of a pane tore holes. A single outer sheet
  with its ceramic border fixed the coverage. Transferring normals from the
  double wall still picked up inward normals. Clear old split normals and
  recompute them on the outer sheet. Check each corner against the expected
  outward direction (Valor used a minimum dot product of 0.5).

## Pack and verify in the game

Pack L1–L4 together in a VLOD1 base pack with shared materials and textures.
Stream L0 separately as a high-detail GLB. Save both hashes, the loader
configuration, rebuild commands and a list of which features each level supports.
Check the files with the actual decoder, including a corrupt copy.

In an isolated game build, load the delivery files by hash. Exercise all five
levels, every adjacent transition in both directions, a camera cut, a cold
walk-up, entry and driving. Record the active levels and memory. Check the
following against the configured distances and timings.

- Boot on the base pack. Delay the high-detail fetch. Keep L1 visible until
  L0 arrives. Valor requested it at 24 m or on selection, capped L0 at two
  cars, and released its GPU memory after all cars of that type stayed beyond
  40 m for four seconds. Test eviction even with no visible cars, then return.
- Check complementary dither masks at mid-fade, matching poses and shadows,
  and the return to ordinary drawing. Valor used a quarter-second fade.
  Hold inside each distance band to catch repeated switching.
- Drive through a 50-car scene by day and on a rainy night. Compare the same
  camera and settings with and without the fleet, then with fixed detail.
  Record frame times without capture or overlays. Inspect separate full-size
  frames for glass, reflections, lamps, silhouette and shadow changes.

Give the independent reviewer the original references and matched master and
game views. Keep the review, fixes, rerun results and final package together.
