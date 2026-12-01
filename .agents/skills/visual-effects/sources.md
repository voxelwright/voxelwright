# Visual-effects sources: what was opened, and what wasn't

Read 2026-12-01 for #357. **Opened** means the text was read: PDFs downloaded and extracted with `pdftotext`, web pages
fetched and stripped to text, and each quote matched against that text. **Opened (fetcher)** means a fetching agent
read the page verbatim and returned the quote. **Summary** means only a model's summary was seen; use no number from
it as a constant. **Not opened** means tried and not reached. Temporal sources (Karis, Pedersen, Salvi, FSR 2) are
listed in [../rendering/sources.md](../rendering/sources.md) and quoted here from there.

## Our code

| Source | Used for | Verdict |
|---|---|---|
| `engine/page/*.ts` effect files and `main.ts`, `engine/core/src/bodies.rs` (`G`, `STEP`), `engine/core/src/fire.rs` (`SHOWN`) as of `f6c6b401` | every fact in [references/facts.md](references/facts.md) | Opened (a reader, then spot checks of the claims the rules rest on) |

## Particles and compositing

| Source | Used for | Verdict |
|---|---|---|
| Iain Cantlay, *High-Speed, Off-Screen Particles*, GPU Gems 3 ch. 23, [page](https://developer.nvidia.com/gpugems/gpugems3/part-iv-image-effects/chapter-23-high-speed-screen-particles) | fill rate; scales 1 to 8; halo; max of four depths; mixed resolution; 25 / 51 / 61 fps | Opened (fetcher) |
| Tristan Lorach, *Soft Particles*, NVIDIA 2007, [PDF](https://developer.download.nvidia.com/whitepapers/2007/SDK10/SoftParticles_hi.pdf) | sharp edges at intersections; depth-difference fade; contrast curve | Opened |
| Shawn Hargreaves, [*Premultiplied alpha*](https://shawnhargreaves.com/blog/premultiplied-alpha.html) (2009) | blend equation; superset of additive and alpha; filtering correct | Opened (fetcher) |
| Tom Forsyth, *Premultiplied alpha* | associativity; one render state | Summary (the post body was not returned verbatim; not quoted) |
| Morgan McGuire and Louis Bavoil, *Weighted Blended Order-Independent Transparency*, JCGT 2013, [PDF](https://jcgt.org/published/0002/02/09/paper.pdf) | α = 0.35 particles; dark-to-light switch; "accurate rendering of the poor model"; no popping | Opened |
| Gareth Thomas, *Holy Smoke! Faster Particle Rendering using Direct Compute*, GDC 2014, [slides](https://www.slideshare.net/DevCentralAMD/holy-smoke-faster-particle-rendering-using-direct-compute-by-gareth-thomas) | alive and dead lists; depth-buffer collision limits; no global sort; tiles; 5.2 vs 3.4 ms, 27.3 vs 6.2 ms | Opened (fetcher; slide text) |
| Unreal Niagara and Unity VFX Graph bounds documentation | fixed bounds and culling | Not opened (403, 404) |

## Smoke and fluids

| Source | Used for | Verdict |
|---|---|---|
| Jos Stam, *Stable Fluids*, SIGGRAPH 1999, [PDF](https://www.dgp.toronto.edu/public_user/stam/reality/Research/pdf/ns.pdf) | unconditional stability; numerical dissipation | Opened |
| Fedkiw, Stam, Jensen, *Visual Simulation of Smoke*, SIGGRAPH 2001, [PDF](https://web.stanford.edu/class/cs237d/smoke.pdf) | vorticity confinement `ε h (N × ω)` and why | Opened |
| Mark Harris, *Fast Fluid Dynamics Simulation on the GPU*, GPU Gems ch. 38, [page](https://developer.nvidia.com/gpugems/gpugems/part-vi-beyond-triangles/chapter-38-fast-fluid-dynamics-simulation-gpu) | stable for any step (verbatim); boundaries (verbatim); 40 to 80 Jacobi iterations, not below 20 | Opened (the iteration sentences matched against the page by the author) |
| Andrew Schneider, *The Real-time Volumetric Cloudscapes of Horizon Zero Dawn*, SIGGRAPH 2015 | Beer's law and powder | Opened (see rendering's sources) |

## Craft: timing, readability, shake, flashes

| Source | Used for | Verdict |
|---|---|---|
| VFX Apprentice, [*10 Design Tips from the League of Legends VFX Style Guide*](https://www.vfxapprentice.com/blog/10-league-of-legends-vfx-design-tips) | peak value saved for the primary flash; three-stage lifetime, peak in the first quarter; clean fade; primary and secondary effects | Opened (a secondary write-up of Riot's guide; the guide itself was not found) |
| Antonio Gil, [*VFX as game design tools*](https://www.gamedeveloper.com/design/vfx-as-game-design-tools-the-ludology-of-vfx-in-god-of-war-ragnarok-and-halo-infinite), Game Developer | shape, colour, timing, scale, contrast; core-mechanic VFX unambiguous everywhere | Opened |
| Squirrel Eiserloh, *Math for Game Programmers: Juicing Your Cameras With Math*, GDC 2016 | trauma, power curve, noise | Not opened (Vault page only; slides 404) |
| Bevy, [*2D screen shake* example](https://bevy.org/examples/camera/2d-screen-shake/) | trauma decays; exponent 2.0 and why; credited to Eiserloh | Opened |
| W3C, [*Understanding SC 2.3.1: Three Flashes or Below Threshold*](https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html), WCAG 2.2 | three flashes a second; 10 % luminance and 0.80; red flash; 0.006 sr, 25 % of 10°; 341 × 256 | Opened (fetcher) |
| Jorge Jimenez, *Next Generation Post Processing in Call of Duty: Advanced Warfare*, SIGGRAPH 2014, [page](http://www.iryoku.com/next-generation-post-processing-in-call-of-duty-advanced-warfare) | bloom firefly weighting per 2 × 2 block; tent upsample | Opened (fetcher; the author's replies in the page's comments; slides too large to fetch). Not used in the skill's rules |
| realtimevfx.com | community practice | Not opened (TLS error) |
