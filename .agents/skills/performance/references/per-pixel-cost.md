# What a rendered pixel costs, and how others keep it down

Version 1, 2026-12-05 (#704, Gate 3 lane P2). Read before cutting, or adding to, what the march does for every pixel
(`engine/page/march.ts`, `march-trace.ts`, `march-shade.ts`), or before proposing a way to shade or trace fewer
pixels. Every line cites what was opened ([sources.md](../sources.md), "Per-pixel cost"). *(recall)* marks what was
not re-read: use it as direction, never as a constant.

## Ours, measured

`node scripts/frame-ledger.mjs --only march,census` measures both tables; `guide/engine-page.md` ("The march in
parts") has the reading in full. Embarcadero chase camera, 10 PM, M1 Pro, Chrome 158 on Metal, every GPU turn held.
The whole frame cost 15.9 ms + 31.4 ms a rendered megapixel there, and the march is three quarters of the second
figure.

| Part of the march | ms a rendered megapixel |
|---|---|
| Shading, all of it | 15.2 (and about 1 ms that does not grow) |
| in it: the sun's shadow taps | 5.1 |
| in it: normals fitted from neighbour cells | 3.4 |
| in it: autotile and bevels | 2.7 |
| in it: road marks | 2.1 |
| in it: mirrors' sky and glints | 1.5 |
| in it: haze and aerial perspective | 1.2 |
| in it: the lighting itself with its GI, ReSTIR and GTAO lookups | 3.8 |
| Visibility trace, all of it | 6.8 |
| in it: one ray in four pixels | 2.8 |
| in it: the flat fill between them | 1.0 |
| in it: the rays the fill could not answer for | 5.5 |
| The beam, a quarter of the size each way | 1.4 |
| Split reflections, half size | 1.5 |
| GTAO, half size | 0.3 |

The census counts the visibility rays' steps at 960 x 540, as a frame traces them and as one plain ray a pixel:

| Station | steps a pixel, as drawn | one plain ray | answered by the fill, no ray | pixels within 30 m | past 100 m | sky |
|---|---|---|---|---|---|---|
| Start line | 9.1 | 21.2 | 18% | 52% | 5% | 25% |
| Embarcadero | 7.6 | 22.6 | 22% | 47% | 6% | 32% |
| Tunnel | 9.2 | 16.6 | 15% | 98% | 0.1% | 0% |
| Broadway uphill | 7.2 | 13.1 | 24% | 82% | 3% | 4% |

Rays are short already, so the trace's time is what a ray costs to set out and to land, and from a chase camera
there are next to no far pixels.

How to read it: a part's cost was got by leaving it out and timing the frame, so parts that overlap on the GPU are
each credited with a little of the other, and repeats of one part ranged over about 1 ms. Trust an order of size
and a ranking, not a tenth of a millisecond.

## What the sources do, against those costs

| Technique | Who, and what they say | The cost of ours it is aimed at | Where we stand |
|---|---|---|---|
| **A coarse, conservative distance picture first** ("beam optimization") | Laine and Karras cast one ray for each corner of 4 x 4 or 8 x 8 pixel blocks, stop it at the first voxel "not large enough to certainly cover at least one ray in the coarse grid", and start each pixel's ray at the least of its block's four corners less a constant. On their CITY scene it took 89.1 to 106.0 Mrays/s at 1024 x 768 and 97.4 to 123.8 at 2048 x 1536: the gain grows with resolution [ESVO]. | The visibility trace, 6.8 ms a megapixel. | Built: `cs_beam`, a quarter of the size each way, 1.4 ms a megapixel. The census says how many steps it leaves a ray. |
| **Stop descending at a voxel smaller than the pixel** | The same traversal ends "whether the voxel is small enough", by comparing its size "against a linear function" of the distance, before it knows whether the ray meets it [ESVO, Figure 8, line 11]. | The trace's steps far away. | Built (`width > 4`, `16`, `64` in `march`), and it never fires at a racer's render size: our boxes already switch to cells twice as big every 45 to 51 m x 2^L, which at 540 rows are 0.85 to 1.7 pixels wide. The level boxes are our level of detail; a rule on top of them buys nothing until the render is under about 300 rows. |
| **Keep the path down the tree** | "The most impactful optimization": after a step the ray backs up to the common ancestor and does not start from the root: 16,903 to 8,896 cycles a ray [64-tree]. | Every step of every ray. | Built from the start (`have`, `held` in `march`; `cell-engine`, "What made rays affordable", 1). |
| **Step over an empty 2 x 2 x 2 of a node's children** | One test of the node's 64-bit mask against a pattern (`0x00330033` shifted) says the eight children round the ray are empty, and the step is as wide as two: 8,898 to 7,052 cycles a ray, "21% faster" [64-tree]. | The trace: coarse rays 2.8 and edge rays 5.5 ms a megapixel. | **Built in #704** (`OCTANT_SKIP`, `emptyOctant` in `march-trace.ts`), at three levels (sectors, 16-cell blocks, 4-cell blocks). A plain ray takes 9% fewer steps at the Embarcadero and 1.6% fewer on Broadway: our tight boxes and roofs had taken most of what the source's 21% was made of, and with the beam's head start a ray is only 7 to 9 steps. |
| **Mirror the ray into one octant** | Flip the coordinates so the direction is always negative and XOR the child index: "around 10%" [64-tree]. | The trace. | Not built. Our steps take `sign(rd)` as vectors, which a GPU does without a branch; measure before believing 10% carries over. |
| **Trace secondary rays in something coarser than the world** | Teardown's rays after the G-buffer go through one world volume of 1 bit a voxel, eight voxels to a byte, with two or three mips, not through the objects' own volumes; ambient occlusion is two rays a pixel capped at 24 units, reflections one ray capped at 32, a light one ray, and noise from a blue-noise texture is cleaned by a blur and the last frame [Teardown-acko, Teardown-jdm]. | Sun shadows, reflections, AO. | Ours go further for the sun: no ray at all, a map (`sun.ts`). But reading the map softly is our dearest shading part (5.1 ms a megapixel: 8 taps a lit pixel to find a penumbra, 20 inside one). Reflections are traced at half size on a list of reflective tiles (1.5); AO is GTAO at half size (0.3). |
| **Find where the dear filter is needed at low resolution, and skip it elsewhere** | GTA V blurs its shadows only where a pre-pass at an eighth of the size found an edge: elsewhere "the pixel shader immediately outputs 1 and skips all the heavy blur computation" [GTAV-1]. | The sun's shadow taps, 5.1 ms a megapixel. | **Tried in #704 and taken out.** A second sun map an eighth of the side, holding the least and greatest depth of each 8 x 8 texels and four round them, read first: the same picture to the byte, and more texels read, not fewer (6.3 a pixel for 5.7; 8.3 for 8.0). A lit surface is its own nearest occluder in a sun map, so raw depths can only answer early in deep shade. GTA V's pre-pass classifies the *result* (shadowed or not) at an eighth of the size, which is what to try next: the shadow term itself at half size with the plane-aware upsample GTAO and GI already use. |
| **Everything that is not the main picture at a fraction of its size** | GTA V: SSAO "at half the original resolution" with a depth-aware blur in two passes; the mirror map of the world from 128 x 128 cube faces of low-poly scenery (about 30 draw calls a face); planar reflection at 240 x 120; light shafts at half; bloom down to a sixteenth [GTAV-1, GTAV-2]. | GI, reflections, AO, fog. | Built: GTAO, GI, ReSTIR and split reflections at half size, froxel fog on its own grid. |
| **Far things as something cheaper than themselves** | GTA V at night: "every single small light spot you can see is a quad rendered with a small 32x32 texture", instanced; a far car is two headlights; far terrain "a single draw-call pushing only 2500 triangles"; fog "conveniently hides the lack of details" [GTAV-1, GTAV-2]. | Far pixels of the trace and the shading. | The far model draws past 500 m (`far.ts`); cells coarsen by box. The census has the far pixels' share: under 6% of pixels meet anything past 100 m and 0.3% anything past 300 m, so there is nothing here for us to win at a chase camera's height. |
| **Shade fewer pixels where nobody can tell** (variable-rate shading) | Gears 5 picks a rate for each 8 x 8 tile from a Sobel edge filter on the last frame's luminance, reprojected. At 4K on an RX 6900 XT: 13.3 ms to 12.3, 12.1 and 11.9 (8, 10 and 12%) for three qualities, and 23.0 to 19.8 (14%) with screen-space GI on. It found "diminishing returns" at "resolutions of 1080p or lower", and its edge filter also caught what motion blur had smeared [Gears-VRS]. | The shading, 15.2 ms a megapixel. | Not built. WebGPU has no shading-rate attachment, so it would be ours to write in the shading pass (Call of Duty did it in software [COD-VRS], snippet only). We already render at 540 to 756 rows, where Gears found little left to win, and the upscaler (lane P1) is the one place that decides how few pixels are enough. |
| **Draw half the pixels and rebuild the rest from the last frame** (checkerboard) | Rainbow Six Siege: "up to 50% faster rendering times without great quality loss" (the talk's abstract; hardware and resolution not given) [R6-CB]. | Trace and shading together, 23.4 ms a megapixel. | Not built. It is the same decision as the render scale: the temporal upscaler already rebuilds a frame from fewer pixels. One or the other, and P1 owns it. |
| **Shade a surface once, not once a pixel a frame** | Texel or object-space shading: the costs that depend only on where a surface is (its colour, its fitted normal, its shadow) are kept in the surface's own space and reused *(recall: Hillesland and Yang 2016, Oxide's Nitrous; not opened)*. | Colour, normals, trims, marks and shadow taps together: about 13 of shading's 15.2 ms a megapixel depend on the surface and not on the eye. | Not built. It is the only item here that could halve the shading at an equal picture; it needs a cache keyed by cell and face that survives edits. A project, not a cut. |

Open-world racers and their frames (level of detail at speed, async compute, budgets, vehicle LODs) are in
[open-world-racing.md](open-world-racing.md), written the same day against the whole frame; this file is the
march's own pixels. No primary source on a racer's per-pixel budget was found for either (the Forza Horizon and
Criterion talks that turned up were about skies, paint and buildings). GTA V stands in for RAGE.

## What follows for us

1. **Reads, not arithmetic, are what shading pays for.** Its dearest parts each ask the tree or a map many times a
   pixel: 16 cells round a wall (13 reads each), 2 to 5 for trims, 8 to 20 shadow taps, a list of road segments.
   Before adding a lookup to `litPrimary`, count its reads a pixel and say what they cost a megapixel.
2. **Ask a neighbourhood through one walk down the tree.** `solidNear` and `kindNear` (#704) keep the sector's
   entry and the 16-cell block's node between calls: the same answers, a third of the reads. `stepWall` did the
   same by hand for its own five cells. A new neighbour lookup in shading uses them; order the cells so those in
   one block follow each other.
3. **A cut that changes no pixel needs no judge.** #704's cuts are held by `engine/test/march-cuts.mjs` to
   the same picture (to the byte, or within 0.4% of pixels for a step's rounding) and to a count of steps, with no
   clock in the check. A cut that does change the picture goes to the lead's QA pass with a frame pair.
4. **Count the work a cut saves before timing it.** A tally in the shader (walks down the tree, texels read,
   segments walked), shown through a step-count picture, is exact on a machine too busy to time anything, and it
   took one cut out: the sun maps' spans read more texels than they saved.
5. **Halving the march's per-pixel cost at an equal picture is not on this list.** The exact cuts found are worth
   CUTS_TOTAL. The rest is either fewer pixels (the upscaler's question) or a surface cache.
