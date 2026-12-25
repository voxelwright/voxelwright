# What a rendered pixel costs, and how engines keep it down

Read before cutting, or adding to, what the marcher does per pixel (`engine/page/march.ts`, `engine/page/march-trace/`, `engine/page/march-shade/`), or before proposing a way to shade or trace fewer pixels. Sources are tracked in [../sources.md](../sources.md).

## Measuring our marcher

Use `node scripts/frame-ledger.mjs --only march,census` or `node engine/test/play-gate.mjs --ablate` on `knz-omarchy` (RTX 4090 / UHD 770) to attribute pass costs honestly. Always verify GPU cuts hit `>= 0.4 ms` savings on RTX 4090 Ultra (`#2646`), and prefer ablating a pass over trusting raw timestamp spans when passes overlap on the GPU.

## Per-pixel reduction techniques against our marcher

| Technique | Mechanism | Cost of ours it targets | Where we stand |
|---|---|---|---|
| **Coarse conservative beam pre-pass** | Laine and Karras cast one ray per 4×4 or 8×8 pixel block corner, stop at the first voxel too small to cover a coarse ray, and start each fine ray at the min of its block's corners minus epsilon. On their CITY scene it raised throughput from 89.1 to 106.0 Mrays/s at 1024×768 and 97.4 to 123.8 at 2048×1536 [ESVO]. | Visibility trace. | Built: `cs_beam` at quarter resolution per axis. |
| **Distance-based LOD stop** | Stop descending once a voxel projects smaller than a pixel (`width > threshold` as a linear function of distance) [ESVO, Fig. 8]. | Far trace steps. | Built in our hierarchical brick/box levels; distant cells already coarsen by level distance. |
| **Keep ancestor state down the hierarchy** | Resume traversal from the common ancestor after a step instead of restarting from the root (`cell-engine`). | Every step of every visibility ray. | Built from the start in the marcher traversal loop. |
| **Trace secondary rays in a coarser volume** | Run post-G-buffer secondary rays (AO, reflections, local lights) through a low-bit mipmapped occupancy volume rather than full-detail geometry, paired with blue-noise dithering and temporal filtering. | Sun shadows, reflections, AO. | Sun shadows use a shadow map (`engine/page/sun.ts`) instead of rays; soft penumbra taps remain one of the heaviest shading costs. Reflections run at half size on reflective tiles; GTAO runs at half size. |
| **Low-res shadow edge classification** | Classify shadowed vs lit pixels at low resolution (e.g. 1/8× or 1/2×), immediately skipping heavy penumbra filter taps in fully lit or fully shadowed regions. | Sun shadow filter taps. | Tried raw min/max depth spans at 1/8× and removed (read *more* texels because lit surfaces are their own nearest occluders). Classifying the *shadow term* itself at half-res with plane-aware upsampling is the viable path. |
| **Half-resolution secondary passes** | Run SSAO/GTAO, GI, reflections, and volumetrics at half or lower resolution with depth/normal-aware bilateral upsampling. | GI, reflections, AO, fog. | Built: GTAO, GI, ReSTIR, and split reflections run at half size; froxel fog runs on its own low-res grid. |
| **Cheap distant stand-ins** | Render far scenery (`> 500 m`), distant lights, and far vehicles as low-poly meshes, impostors, or instanced point/quad sprites, aided by aerial fog. | Far pixels of trace and shading. | Built: `engine/page/far.ts` draws past 500 m, and vehicles use 5-tier `VLOD1` meshes. From a street-level chase camera, < 6% of pixels hit past 100 m. |
| **Variable-rate shading (VRS)** | Compute a per-tile shading rate from a luminance/edge pass on the previous frame (hardware VRS or software shading-rate dispatch). Yields ~8–14% at 4K with diminishing returns at 1080p and below. | Primary shading. | Not built. WebGPU has no shading-rate attachment; software VRS would live in the shading pass, and render-scale / TSR already controls pixel count at lower internal heights. |
| **Checkerboard reconstruction** | Shade half the pixels in a checkerboard pattern and reconstruct the missing half temporally. | Trace + shading combined. | Not built. Overlaps with render-scale + temporal upscaling (`engine/page/res-governor.ts`), which owns the pixel-count knob. |
| **Surface / object-space shading cache** | Cache view-independent shading terms (albedo, fitted normals, trims, road markings, static shadows) in surface space and reuse across frames *(recall: Hillesland & Yang 2016)*. | View-independent primary shading terms (colour, normals, bevels, road marks, sun taps). | Not built. The only technique here that could roughly halve shading cost at equal visual resolution; requires an edit-invalidated cache keyed by brick/face. |

## What follows for us

1. **Memory reads, not ALU, dominate shading.** Neighbour cell lookups, bevel/trim checks, shadow taps, and road-segment queries pay per-texel bandwidth. Before adding a lookup to primary shading, count its reads per pixel and measure its ms/frame cost.
2. **Query a neighbourhood through one hierarchy walk.** Reuse the sector/brick lookup across adjacent neighbour samples (`solidNear` / `kindNear`) and order neighbour probes so samples inside the same brick run back-to-back.
3. **Pixel-identical cuts need no visual judge.** Exact algorithmic cuts are guarded by `engine/test/march-cuts.mjs` for image parity and step counts with no wall-clock noise; cuts that alter pixels require side-by-side frame review.
4. **Count work saved before trusting wall-clock deltas.** Shader counters (hierarchy walks, texel reads, segments visited) catch counterproductive ideas deterministically before GPU timing noise hides them.
5. **Big wins require either fewer shaded pixels or a surface cache.** Exact micro-cuts shave modest overhead; halving shading cost at equal resolution requires either temporal upscaling (with owner sign-off under `#1598`) or a view-independent surface cache.
