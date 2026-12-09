# Open-world racing at speed: what shipped engines do, against our measured frame

Version 1.1, 2026-12-08 (#957: cars are the fixed cost in a chase). Version 1, 2026-12-05 (#704, lane G3-F1). Read it beside the frame-cost ledger in
[guide/engine-page.md](../../../../guide/engine-page.md#the-frame-cost-ledger): every technique below is judged by
whether it removes a cost that ledger measured. A technique that answers a cost we do not have is listed as such, so
nobody builds it on the strength of its name.

Evidence classes, as in [sources.md](../sources.md): **Opened** (the page was fetched and read on 2026-12-05; only
these are quoted or give numbers), **Listing** (only the talk's abstract, slide titles or a search summary were seen),
**Recall** (not re-read; direction only, never a constant).

## Our frame, in one paragraph

Measured 2026-12-05 on the M1 Pro, at the Quick Race's first pick (10 PM, fog 0.1, dry), on a 1920x1080 canvas, with
every GPU turn held. A frame costs **16 to 17.5 ms fixed plus 34 to 43 ms a render megapixel** at
the start line, the Embarcadero, the tunnel and Broadway uphill. At the governor's floor (scale 0.5, 0.52 MP) that
is 34 to 40 ms; the fixed part alone is the 16.7 ms of a 60 fps frame. The page's own thread spends 3 to 6 ms of work
a frame standing and 6.4 to 7.1 ms in a race, so the frame is the GPU's. Left out one at a time at the Embarcadero at
scale 0.5 (32.4 ms): shading 9.9 ms, the TAA resolve 7.2, local lights 5.0 (ReSTIR 1.4 of it), GI 5.0, the far model
2.4, cars and pieces 1.7, the froxel fog 1.6 more than the plain fog that replaces it. These overlap (the light loop
and the GI lookup are inside the shading) and do not add up. Left out one after another they do: the TAA resolve is 22% of the frame, the shading 21%, GI 13%,
local lights 6%, the fog 5%, the far model 5%, cars 2%, and 25% is left for the visibility trace, GTAO and the last
pass (that run was 1.55 times slower than the rest, so only its shares are used).

## 1. Costs that do not shrink with the render scale

**What others do.** They keep every pass that is not the final resolve at the render resolution or below it, and they
state the resolution of each pass.

- GTA V (PC, Courrèges' frame study, Opened) runs SSAO "at half the original resolution", generates light shafts "at
  the half resolution", measures tone-map luminance on a buffer "downscaled to ¼th of the resolution" and blooms from
  "1/16th of the original size". Its planar water reflection is "a tiny 240x120 texture" and its reflection cubemap is
  128x128 a face.
- Guerrilla's Decima reached 2160p on PS4 Pro by checkerboard: half the pixels a frame, resolved with the
  anti-aliasing pass (Listing; how it works is Recall).
- Call of Duty: Modern Warfare shades parts of the frame at a rate "matched to how much detail the image needs" in
  software, in compute, because hardware VRS covered too few devices (Listing: Activision's abstract).
- idTech 6 lists "Dynamic Resolution Scaling" and "Async Post Processing" in its frame-cost section (Listing: slide
  titles only; the per-pass table was not readable).

**Ours.** Half the frame at the floor is fixed. The TAA resolve is sized by the canvas, not by the render
scale: 5.6 to 6.5 ms on the clock at 2.07 MP of output whatever the scale, and 7.2 ms saved with it left out (the
bloom behind it shrinks to the render's size too). The GI's cascades are a clipmap of fixed size (1.4 to 2.6 ms of its
2.0 to 4.5), the froxel volume is a fixed grid (2 to 5 ms on its clock in every race frame, since every race preset
has fog), and 77 to 152 clustered lamps are lit at night whatever the scale.

**Verdict.** This is our largest measured cost and the one the dynamic resolution governor cannot reach: a governor
that lowers the render scale saves nothing in a pass sized by the canvas, the clipmap or the froxel grid. Budget each
such pass in ms, state its resolution beside its name (rendering rule 16), and give the governor quality steps that
shrink them (it has three: `giHalfRate`, `fogHalfRate`, `sunTilesHalfShare`).

## 2. Level of detail and impostors at speed

**What others do.**

- GTA V picks each object's mesh by distance in a compute shader: "an object will be drawn with a lower or
  higher-poly mesh, or not drawn at all", and hides the switch with alpha stippling. Whole districts in the distance
  are one draw call: the Vinewood Hills are "a single draw-call pushing only 2500 triangles". A distant car is two
  headlight sprites: "only 2 headlights are enough to create the illusion", and "as you come closer, the LOD increases
  and eventually the full model of the car is drawn". Flying, "meshes are also drawn at a lower LOD than when
  walking/driving" (Opened).
- Forza's tool vendor says of racing games: "we can leverage the speed of the cars to mask LOD transitions. So, when a
  car speeds by, we can be more aggressive with how we switch LOD level", and "what matters is the objects movement
  relative to the camera" (Opened: Microsoft Game Dev, Simplygon).
- Unreal Engine 5 replaces authored LOD chains with clusters picked to a pixel-error bound (Nanite) and merges far
  blocks into baked proxies (HLOD) (Recall).

**Ours.** The march already draws the world at a level of detail picked per ray: a coarser level of cells where a
cell is under `march.detail` pixels, and the far model past the boxes. It needs no LOD chain for the city. What it
does not have is any use of speed: `detail`, the GI's amortisation and the reflection passes are the same at 0 and at
240 km/h. Moving costs 5 ms a frame at 120 km/h and 8 ms at 240 on a free camera, none of it in the
march's span, which stays 24 to 25 ms; what it is in was not found.

**Verdict.** Worth a time-boxed experiment, not a build: raise `march.detail` and shed the split reflections with
speed, behind a switch, and measure the march's span on the speed runs. The ledger says how much the march has to
give; the picture at speed, judged beside a still, says whether it shows.

## 3. Visibility and occlusion

**What others do.** GTA V draws front to back for early-Z and frustum-culls shadow casters (Opened; the study never
mentions occlusion queries). Assassin's Creed Unity culled clusters of triangles on the GPU against a depth pyramid
built from the last frame's occluders (Listing: the deck's sections are "Mesh Cluster Rendering" and "Occlusion Depth
Generation"). Nanite tests against the last frame's depth pyramid, draws, then retests what was hidden (Recall).

**Ours.** A marched ray stops at the first thing it hits, so the city needs no occlusion culling: its cost is steps
a ray, and the quarter-resolution beam pass is our depth pyramid. Occlusion matters only for what is rastered over
the march: cars, people, signs. The ledger's `pieces` row is 1.7 ms at the Embarcadero with street traffic in view, and
people, signs, wheels and the shade under things are each under the 0.5 ms the measurement can tell apart.

**Verdict.** Does not address a measured cost today. Revisit when the ledger's `pieces` row grows with a race of
twenty cars.

## 4. Async compute

**What others do.** Frostbite's frame graph can move a pass to the async compute queue from its setup, and extends
resource lifetimes to the sync point so the overlap is safe (Listing). DOOM (2016) used async compute for "gpu
particles / tex transcoding / most post-processes" (Listing: Sousa, quoted second-hand).

**Ours.** WebGPU has one queue and no second one to overlap with: a compute pass runs where it is encoded. The idea
that carries over is the one underneath it, that a pass need not finish in the frame that started it. We already do
that three ways: the GI's cascades are re-traced over 8 frames, the sun's map tiles have a twelfth of a moving frame,
and the froxel volume can be refreshed every other frame. The governor's three quality steps shed together (`shedAll`: GI over 16 frames, fog
every other frame, half the sun's share) saved 0.2 ms with a spread of 1.2 ms on a standing view: at most about 1 ms,
with the sun tiles' half untested on a moving one.

**Verdict.** Not available to us. Amortise further instead, and count what each amortised pass costs in the frame it
does run in, which is what a late frame is made of.

## 5. A budget for every system

**What others do.** They write the budget down per system, in the unit the system is counted in. Turn 10 on Forza
Motorsport 7: "With a budget of 33 microseconds to render each car, we could only achieve this if we rendered the
entire car in a single draw call" (Opened). GTA V's study counts a frame as "4155 draw calls, 1113 textures involved
and 88 render targets", about 1,900 of the draw calls for the G-buffer, about 1,000 for four shadow cascades in one
1024x4096 texture and 650 for the water's planar reflection (Opened).

**Ours.** We had one number, the march's span, and a governor steering the render scale by it. The ledger shows the march's span is 72 to 77% of the frame at the floor. The governor's
samples (`fixedGpuMs`) count that span, TAA, the froxel fog, dynamic shadows and clouds; the far model (2.4 ms), the
cars (1.7) and the last pass are in none of them.

**Verdict.** Adopt it. The ledger is the first budget table; `scripts/frame-ledger.mjs` re-measures it by one
command, and a pass that grows shows in the PR that grew it.

## 6. Vehicle level of detail for many cars

**What others do.**

- Forza Motorsport 7 went from 16 to 24 cars on track by drawing "the 9 cars furthest from the player with a new
  low-cost LOD": a generated proxy mesh drawn in one draw call, with its materials rebuilt at race load "to allow for
  custom paint liveries" (Opened).
- The same vendor's advice for racing games: give the back of the car more detail, since that is what a racer looks
  at; use a remeshed proxy "with a new simple baked material" for distant vehicles, and address "draw calls and
  transparent materials" there too (Opened).
- GTA V reflects the world in the player's car from one cubemap "generated in realtime at each frame", 128x128 a
  face, "about 30 draw calls" a face of very low-poly scenery, in which "characters and cars are not rendered". It is
  then folded into a dual-paraboloid map because the top hemisphere is the one mostly used (Opened).

**Ours.** Race cars are voxel bodies drawn in the shared overlay pass with a glass pass after them; none is a
hero mesh yet, so the reflection probe is idle in a race. Leaving every car and loose piece out saved 1.7 ms at the
Embarcadero and 1.1 ms in the tunnel with street traffic in view. The start grid's five cars were not measured on
their own, and what a race adds to a standing eye has no figure yet: Gate 2's race intervals, on a 165 Hz screen,
bracket a frame at 18.2 to 24.2 ms where a standing eye at that canvas and scale costs 19 to 20.

**Update, 2026-12-08 (#957).** In the night chase at Medium on a 1280x720 canvas, cars are the largest fixed cost: `pieces` saved 8.1 to 8.5 ms of a 27 ms frame, `fine` (fine-voxel pieces) 3.5 to 3.9, `streetCars` (hero-mesh street cars) 3.1 to 4.1, and fine pieces over 60 m away alone 1.6, with 450,000 to 590,000 faces in view and no level of detail by distance for fine pieces (`guide/engine-page.md`, the `--ablate` names). Forza's far proxy is now the first cut for fine pieces.

**Update, 2026-12-08 (#957, far hero cars).** A street car on its coarse far skin was drawn one call a range in each of two passes (the opaque pass and TAA's surface pass): 16 calls a car for an 8-range skin, about 26 to 29 a car in the chase's census. It is now one call a pass (Forza's one draw call; `hero-mesh.ts` binds each vertex's chart rectangle), held by a check in `engine/test/hero-mesh.mjs` to at most two a far car. One noisy run on a loaded M1 Pro split the far cars' cost about evenly between calls, triangles and the TAA pass (about 1 to 1.5 ms each); the time saved is not yet measured on a quiet GPU.

**Verdict (2026-12-05).** Not the first cut: cars are under 2 ms of a 33 ms frame today. The two ideas to keep for a field of
twenty are Forza's (one draw call and one baked material for the far ones) and GTA V's (a far car is its lamps).
Measure the grid first (`frame-ledger.mjs --only cars`).

## What the ledger says to cut first

Each saving is the part left out alone, which is the most a cut of it can give; they overlap, so they do not add up.
Figures are the Embarcadero and the tunnel at scale 0.5 of a 1920x1080 canvas (33.8 and 40.1 ms a frame).

1. **Let Performance go under scale 0.5.** 34 to 43 ms a render megapixel is the largest term: 0.35 in place of 0.5
   is 9.1 and 12.6 ms less (the sweep). The cost is the picture; judge it beside a still.
2. **Size the resolve and the bloom under the canvas.** 4.1 ms an output megapixel: a 1280x720 canvas in place of
   1920x1080 is 4.4 ms less at every scale (measured), and the TAA resolve left out is 7.2 ms. At 3440x1440 the same
   slope is 20 ms of fixed cost (extrapolated, not measured).
3. **Local lights at night.** 5.0 and 6.2 ms, ReSTIR 1.4 and 1.8 of it, the rest the light loop in the shading with
   88 to 152 lamps in reach.
4. **GI.** 5.0 and 6.4 ms, 1.5 to 3.8 of it fixed cascades. The governor's half-rate step is worth at most 1 ms, so
   this needs a deeper step.
5. **The far model (2.4), the froxel fog at a race's fog of 0.1 (1.6 and 1.1 over plain fog), cars (1.7 and 1.1).**

Measured together, for a standing eye at the Embarcadero: a 1280x720 canvas at scale 0.35 costs 15.0 ms a frame. No
combination has yet been shown to hold a refresh in a race.

## What not to copy

- **Draw-call budgets.** Theirs are rasterisers bounded by draw calls and triangles; our city is one full-screen
  march bounded by steps a ray and by pixels. A draw-call count says nothing about our frame.
- **Authored LOD chains for the city.** The cell tree is the LOD chain.
- **Async compute.** There is no second queue in WebGPU.
- **A cubemap a frame for every car.** GTA V draws one, for the player, of scenery only. Ours rolls its faces and is
  drawn only for a hero car; the ledger's `envProbe` row is idle in a race until hero cars race.

## Sources

| Source | Used for | Verdict |
|---|---|---|
| Adrian Courrèges, *GTA V - Graphics Study*, parts [1](https://www.adriancourreges.com/blog/2015/11/02/gta-v-graphics-study/) and [2](https://www.adriancourreges.com/blog/2015/11/02/gta-v-graphics-study-part-2/) (2015; the PC DirectX 11 build, reverse-engineered, not Rockstar's own account) | Pass order and resolutions, the reflection cubemap, LOD by compute shader, alpha stippling, single-draw-call districts, headlight sprites, draw-call counts | Opened |
| Jesper Tingvall, [How to Create AAA Quality Vehicle LODs for Racing Games with Simplygon](https://developer.microsoft.com/en-us/games/articles/2025/12/level-of-detail-vehicle-models-simplygon/) (Microsoft Game Dev, 2025) | Speed masks LOD switches; proxies for distant vehicles; detail on the car's back | Opened (through a summarising fetch) |
| Arthur Shek (Turn 10), [Simplygon customer story: Forza Motorsport 7](https://simplygon.com/posts/5f1e97cd-b9e9-4746-b669-d6d6e893b662) (2020) | 24 cars, the furthest 9 as one-draw-call proxies, 33 microseconds a car | Opened (through a summarising fetch) |
| Fabian Bauer (Rockstar), *Creating the Atmospheric World of Red Dead Redemption 2*, [SIGGRAPH 2019 Advances course](https://advances.realtimerendering.com/s2019/index.htm) | That the Rockstar rendering talk this search found is on clouds and fog, not on LOD, streaming or frame budgets | Listing |
| Ulrich Haar and Sebastian Aaltonen, [GPU-Driven Rendering Pipelines](https://advances.realtimerendering.com/s2015/aaltonenhaar_siggraph2015_combined_final_footer_220dpi.pdf) (SIGGRAPH 2015) | Cluster culling against an occlusion depth pyramid | Listing |
| Brian Karis, Rune Stubbe, Graham Wihlidal, [Nanite: A Deep Dive](https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf) (SIGGRAPH 2021) | Cluster LOD to a pixel-error bound, two-pass occlusion | Recall |
| Yuriy O'Donnell, [FrameGraph: Extensible Rendering Architecture in Frostbite](https://gdcvault.com/play/1024612/FrameGraph-Extensible-Rendering-Architecture-in) (GDC 2017) | Async compute decided per pass in the frame graph | Listing |
| Tiago Sousa and Jean Geffroy, [The Devil is in the Details: idTech 666](https://www.advances.realtimerendering.com/s2016/Siggraph2016_idTech6.pdf) (SIGGRAPH 2016) | That a frame-cost table, dynamic resolution and async post are in it; the numbers were not readable (the PDF is over the fetch limit) | Listing |
| Michal Drobot, [Software-based Variable Rate Shading in Call of Duty: Modern Warfare](https://research.activision.com/publications/2020-09/software-based-variable-rate-shading-in-call-of-duty--modern-war) (SIGGRAPH 2020) | Shading rate picked per region, in software | Listing |
| Giliam de Carpentier and Kohei Ishiyama, [Decima Engine: Advances in Lighting and AA](https://www.advances.realtimerendering.com/s2017/DecimaSiggraph2017.pdf) (SIGGRAPH 2017) | 2160p by checkerboard with the AA resolve | Listing |
| Elan Ruskin (Insomniac), [Marvel's Spider-Man: A Technical Postmortem](https://gdcvault.com/play/1026496) (GDC 2019) | Streaming a city at traversal speed; belongs to lane G3-F2 (streaming), listed so it is found | Listing |

Not found in a primary source on 2026-12-05, so not claimed here: Forza Horizon's own LOD distances or car LOD
counts (Digital Foundry's coverage of Forza Horizon 5 says only that its 60 fps mode pares back reflections, ambient
occlusion, shadows and draw distance and leans on dynamic resolution, and that was read second-hand), and any Rockstar
account of RAGE's streaming or frame budgets.
