# Game-math sources: what was opened, and what wasn't

Read 2026-12-01 for #362. **Opened** means the text was fetched (PDFs extracted to text, slides from the `.ppt`)
and the quote matched against it. **Snippet** means only a title or summary was reached. **Experiment** means we
computed it here. **Not found** means looked for and not reached. Quote only what is Opened or an Experiment.

## Frames, matrices, quaternions

| Source | Used for | Verdict |
|---|---|---|
| Dunn and Parberry, *3D Math Primer for Graphics and Game Development*, free at [gamemath.com](https://gamemath.com/book/): [ch. 1](https://gamemath.com/book/cartesianspace.html), [ch. 4](https://gamemath.com/book/matrixintro.html), [ch. 5](https://gamemath.com/book/matrixtransforms.html), [ch. 6](https://gamemath.com/book/matrixmore.html), [ch. 8](https://gamemath.com/book/orient.html), [ch. 9](https://gamemath.com/book/geomprims.html), [ch. 10](https://gamemath.com/book/graphics.html), [ch. 13](https://gamemath.com/book/curves.html), [app. A](https://gamemath.com/book/geomtests.html) | Handedness and positive rotation; row vs column vectors reverse order; `w` = 1 points, 0 directions; normals by inverse transpose; gimbal lock; quaternion products read right to left; difference `d = b a⁻¹`; slerp and the shortest arc; de Casteljau; C1 vs G1; closest point on a plane | Opened |
| Pharr, Jakob, Humphreys, *Physically Based Rendering* 4th ed.: [transformations](https://pbr-book.org/4ed/Geometry_and_Transformations/Transformations), [applying transformations](https://pbr-book.org/4ed/Geometry_and_Transformations/Applying_Transformations), [bounding boxes](https://pbr-book.org/4ed/Geometry_and_Transformations/Bounding_Boxes), [mathematical infrastructure](https://pbr-book.org/4ed/Utilities/Mathematical_Infrastructure) | Rotation inverse is transpose; normals by inverse transpose; handedness flips iff the 3×3 determinant is negative; transform a box by its eight corners; composition order | Opened |
| Ken Shoemake, *Animating Rotation with Quaternion Curves*, SIGGRAPH 1985, [PDF](https://www.engr.colostate.edu/ECE481A2/Readings/Rotation_Animation.pdf) | Slerp in both forms; chord interpolation speeds up in the middle; opposite points are the same rotation | Opened |
| Ken Shoemake, *Quaternions* tutorial, [PDF](https://nilesjohnson.net/hopf-articles/Shoemake_quatut.pdf) | `q` and `−q` give the same matrix; slerp | Opened (two other mirrors 404) |
| Jonathan Blow, [*Understanding Slerp, Then Not Using It*](http://number-none.com/product/Understanding%20Slerp,%20Then%20Not%20Using%20It/) | Slerp vs nlerp trade-offs | Opened |
| [WebGPU spec](https://gpuweb.github.io/gpuweb/), coordinate systems | NDC x, y in [−1, 1], z in [0, 1]; framebuffer y down | Opened |
| [WGSL spec](https://gpuweb.github.io/gpuweb/wgsl/), matrix types and memory layout | `matCxR` is C column vectors; column-major in buffers; `mat3x3<f32>` size 48 | Opened |
| Lengyel, *Foundations of Game Engine Development* vol. 1 | — | Not found (book paywalled; his [papers index](https://terathon.com/lengyel/) opened). Nothing cited |

## Geometry

| Source | Used for | Verdict |
|---|---|---|
| Amanatides and Woo, *A Fast Voxel Traversal Algorithm for Ray Tracing*, Eurographics 1987, [PDF](http://www.cse.yorku.ca/~amana/research/grid.pdf) | Initialisation, `tMax`, `tDelta`, the strict-`<` 3D loop, cost per step | Opened |
| Tavian Barnes, ray/box parts [1](https://tavianator.com/2011/ray_box.html), [2](https://tavianator.com/2015/ray_box_nan.html), [3](https://tavianator.com/2022/ray_box_boundary.html) | Infinities handle zero direction; `0 · ∞ = NaN` on a face; ternary `min` returns the second argument on NaN; the boundary-safe form | Opened |
| Williams, Barrus, Morley, Shirley, *An Efficient and Robust Ray-Box Intersection Algorithm*, JGT 2005, [PDF](https://people.csail.mit.edu/amy/papers/box-jgt.pdf) | `−0.0` and the sign of `1/d` | Opened |
| Rust std, [`f32`](https://doc.rust-lang.org/std/primitive.f32.html) `min` | "Returns the minimum of the two numbers, ignoring NaN" | Opened (by the lead) |
| `Math.min(1, NaN)`, `Math.min(NaN, 1)` in Node `v26.12.0` | Both `NaN` | Experiment |
| Christer Ericson, [*Floating-point tolerances revisited*](https://realtimecollisiondetection.net/blog/?p=89), [tolerances](https://realtimecollisiondetection.net/pubs/Tolerances/), [GDC 2007 *Numerical Robustness* slides](https://realtimecollisiondetection.net/pubs/GDC07_Ericson_Physics_Tutorial_Numerical_Robustness.ppt) | Combined absolute and relative tolerance; tolerances, shared calculations, fat primitives | Opened |
| Ericson, *Real-Time Collision Detection* | — | Not found (book paywalled). Nothing cited |
| David Eberly, Geometric Tools: [point–segment](https://www.geometrictools.com/Documentation/DistancePointLine.pdf), [point–triangle](https://www.geometrictools.com/Documentation/DistancePoint3Triangle3.pdf) | Projection and clamp; the triangle quadratic | Opened |

## Curves, easing, noise, randomness, sampling

| Source | Used for | Verdict |
|---|---|---|
| Yuksel, Schaefer, Keyser, *Parameterization and Applications of Catmull-Rom Curves*, [PDF](https://www.cemyuksel.com/research/catmullrom_param/catmullrom_cad.pdf) | Only centripetal guarantees no cusps or self-intersections within segments | Opened |
| Wikipedia, [*Centripetal Catmull–Rom spline*](https://en.wikipedia.org/wiki/Centripetal_Catmull%E2%80%93Rom_spline) | Knot formula; α = 0, 0.5, 1 | Opened |
| Pomax, [*A Primer on Bézier Curves*](https://pomax.github.io/bezierinfo/) | No closed-form arc length; distance-to-`t` table | Opened |
| Freya Holmér, [*The Continuity of Splines*](https://www.youtube.com/watch?v=jvPPXbo87ds) | — | Snippet (video page only). Nothing cited |
| Iñigo Quilez: [morenoise](https://iquilezles.org/articles/morenoise/), [gradientnoise](https://iquilezles.org/articles/gradientnoise/), [smoothsteps](https://iquilezles.org/articles/smoothsteps/), [ismoothstep](https://iquilezles.org/articles/ismoothstep/), [functions](https://iquilezles.org/articles/functions/), [warp](https://iquilezles.org/articles/warp/), [fbm](https://iquilezles.org/articles/fbm/), [noacos](https://iquilezles.org/articles/noacos/) | Analytic noise derivatives; smoothstep remap, C1 cubic and C2 quintic; smooth shaping; domain warping; fBm with `G = 2^(−H)` | Opened |
| Quilez, integer hash on Shadertoy | — | Not found (HTTP 403) |
| Ken Perlin, *Improving Noise*, SIGGRAPH 2002, [PDF](https://mrl.cs.nyu.edu/~perlin/paper445.pdf) | `6 − 12t` second derivative; quintic fade; 12 edge gradients | Opened |
| Rory Driscoll, [*Frame Rate Independent Damping using Lerp*](https://www.rorydriscoll.com/2016/03/07/frame-rate-independent-damping-using-lerp/) | `1 − exp(−λ dt)`; `r·dt` can exceed 1 | Opened |
| Robert Penner, [easing](https://robertpenner.com/easing/), [ch. 7 *Tweening* PDF](https://robertpenner.com/easing/penner_chapter7_tweening.pdf) | `(t, b, c, d)` signature | Opened |
| Ryan Juckett, [*Damped Springs*](https://www.ryanjuckett.com/damped-springs/); Daniel Holden, [*Spring-It-On*](https://theorangeduck.com/page/spring-roll-call) | Critical damping; exact closed-form update | Opened |
| Melissa O'Neill, [PCG paper](https://www.pcg-random.org/pdf/hmc-cs-2014-0905.pdf), [bounded rands](https://www.pcg-random.org/posts/bounded-rands.html) | LCG low bits have period `2^b`; modulo bias figures | Opened |
| MDN, [`Math.random`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Math/random) | Seed cannot be chosen or reset | Opened |
| Jarzynski and Olano, *Hash Functions for GPU Rendering*, JCGT 2020, [PDF](https://jcgt.org/published/0009/03/02/paper.pdf) | Recommended hashes per dimension | Opened |
| Sebastiano Vigna, [xoshiro page](https://prng.di.unimi.it/) | `(x >> 11) · 2⁻⁵³` to a double | Opened |
| PBRT 4th ed.: [sampling theory](https://pbr-book.org/4ed/Sampling_and_Reconstruction/Sampling_Theory), [image reconstruction](https://pbr-book.org/4ed/Sampling_and_Reconstruction/Image_Reconstruction), [texture sampling and antialiasing](https://pbr-book.org/4ed/Textures_and_Materials/Texture_Sampling_and_Antialiasing), [image texture](https://pbr-book.org/4ed/Textures_and_Materials/Image_Texture) | Nyquist; aliases; mipmaps; antialiasing procedural textures | Opened |

## Experiments and code checks

| What | Result |
|---|---|
| Quaternion formulas of `joints.rs` `quat_mul` and `bodies.rs` `turn`, evaluated in Node | +90° about +y sends +x to −z; `X·Y` applies `Y` first; camera yaw `y` = turn of −`y` about +y applied to north; walk heading `h` = `y − π/2`; `yawQuat(a)` turns north toward west |
| `cross(east, up)` with east = +x, up = +y | +z = south: the frame is right-handed |
