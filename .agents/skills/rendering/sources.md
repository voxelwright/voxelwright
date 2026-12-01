# Rendering sources: what was opened, and what wasn't

Read 2026-12-01 for #357. **Opened** means the text was read: PDFs downloaded and extracted with `pdftotext`, web pages
fetched and stripped to text, and each quote matched against that text. **Opened (fetcher)** means a fetching agent
read the page verbatim and returned the quote. **Summary** means only a model's summary of the page was seen; use no
number from it as a constant. **Not opened** means tried and not reached. Real-Time Rendering (4th edition) was not
available and is not cited.

## Our code

| Source | Used for | Verdict |
|---|---|---|
| `engine/page/*.ts`, `engine/probe/gpu.ts`, `engine/page/bay.ts` as of `f6c6b401` | every fact in [references/facts.md](references/facts.md) | Opened (two readers, then spot checks of the claims the rules rest on) |

## Temporal

| Source | Used for | Verdict |
|---|---|---|
| Brian Karis, *High Quality Temporal Supersampling*, SIGGRAPH 2014 Advances, [PDF](https://de45xmedrsdbp.cloudfront.net/Resources/files/TemporalAA_small-59732822.pdf) | Halton (2,3); velocity "for everything"; 16:16 velocity; dilation; clip vs clamp; `1/(1+luma)`; translucency, Responsive AA; "firewall" | Opened |
| Lasse Jon Fuglsang Pedersen, *Temporal Reprojection Anti-Aliasing in INSIDE*, GDC 2016, [PDF](https://raw.githubusercontent.com/playdeadgames/temporal/master/GDC2016_Temporal_Reprojection_AA_INSIDE.pdf), [README](https://github.com/playdeadgames/temporal) | closest-fragment velocity; clip toward AABB centre; stricter at speed; tagging moving meshes | Opened (PDF); Opened (fetcher, README) |
| Marco Salvi, *An Excursion in Temporal Supersampling*, GDC 2016, [PDF](https://developer.download.nvidia.com/gameworks/events/GDC2016/msalvi_temporal_supersampling.pdf) | variance clipping, γ = 1, larger γ ghosts | Opened |
| AMD, [FidelityFX Super Resolution 2 README](https://raw.githubusercontent.com/GPUOpen-Effects/FidelityFX-FSR2/master/README.md) | reactive mask for "particles, or alpha-blended objects which do not write depth or motion vectors"; alpha as "a good proxy"; "clamping the maximum reactive value to around 0.9" | Opened |
| Schied et al., *Spatiotemporal Variance-Guided Filtering*, HPG 2017, [PDF](https://research.nvidia.com/sites/default/files/pubs/2017-07_Spatiotemporal-Variance-Guided-Filtering%3A//svgf_preprint.pdf) | α = 0.2; disocclusion tests; < 4 frames; σz 1, σn 128, σl 4; five levels; 4.4 ms at 720p | Opened |
| Yang, Liu, Salvi, *A Survey of Temporal Antialiasing Techniques*, 2020 | history rectification survey | Not opened (404) |

## Light, materials, shadows

| Source | Used for | Verdict |
|---|---|---|
| Google, [Filament: Physically Based Rendering](https://google.github.io/filament/Filament.md.html) | EV100 and exposure; sun and sky lux; windowed falloff; F0 0.16·r², 4 % default; albedo 50–240 sRGB; metals 170–255, iron, aluminium; water 2 %; roughness clamp 0.045 (Frostbite); energy loss at high roughness; GGX, height-correlated Smith, Schlick | Opened (fetcher) |
| Brian Karis, *Real Shading in Unreal Engine 4*, SIGGRAPH 2013 notes, [PDF](https://cdn2.unrealengine.com/Resources/files/2013SiggraphPresentationsNotes-26915738.pdf) | α = roughness²; Schlick G k = α/2; windowed inverse square and why; lumens | Opened |
| Sébastien Lagarde, [*Feeding a physically based shading model*](https://seblagarde.wordpress.com/2011/08/17/feeding-a-physical-based-lighting-mode/) (2011) | albedo of charcoal, asphalt, concrete, grass, snow; 50–240 sRGB; middle grey 187; dielectric F0 0.02–0.05, water, glass | Opened (fetcher; the first 40,000 of 56,000 characters) |
| Tokuyoshi and Kaplanyan, *Improved Geometric Specular Antialiasing*, I3D 2019, [PDF](https://www.jp.square-enix.com/tech/library/pdf/ImprovedGeometricSpecularAA.pdf) | speckles with one sample per pixel; TAA removes highlights; NDF filtering | Opened |
| Microsoft, [Common Techniques to Improve Shadow Depth Maps](https://learn.microsoft.com/en-us/windows/win32/dxtecharts/common-techniques-to-improve-shadow-depth-maps) | acne, Peter Panning, slope-scaled bias, texel-increment snapping, tight-fit caveat | Opened |
| Matt Pettineo (MJP), [*A Sampling of Shadow Techniques*](https://therealmjp.github.io/posts/shadow-maps) | snapping is a net win; normal-offset shadows | Opened |
| Bart Wronski, [*Dithering part one*](https://bartwronski.com/2016/10/30/dithering-part-one-simple-quantization/) (2016) | definition of dithering; white vs blue noise | Opened |
| Blender 4.0 release notes and manual on AgX | AgX toward white; 16.5 stops | Summary (search results only; pages returned nothing to the fetcher) |
| Troy Sobotka, [AgX repository](https://github.com/sobotka/AgX) | AgX's theory | Opened (fetcher; landing page has no theory) |

## AO, GI, many lights

| Source | Used for | Verdict |
|---|---|---|
| Jimenez, Wu, Pesce, Jarabo, *Practical Real-Time Strategies for Accurate Indirect Occlusion*, 2016, [PDF](https://www.activision.com/cdn/research/Practical_Real_Time_Strategies_for_Accurate_Indirect_Occlusion_NEW%20VERSION_COLOR.pdf) | 0.5 ms PS4 1080p half-res; ~100 samples over time; thickness heuristic; multi-bounce cubic | Opened |
| Bitterli et al., *Spatiotemporal reservoir resampling* (ReSTIR), SIGGRAPH 2020, [PDF](https://research.nvidia.com/sites/default/files/pubs/2020-07_Spatiotemporal-reservoir-resampling/ReSTIR.pdf) | 32 candidates; 5 (3) neighbours in 30 px; random neighbours; 10 % depth, 25° normal; M clamp 20×; biased darkening | Opened |
| Crassin et al., *Interactive Indirect Illumination Using Voxel Cone Tracing*, 2011, [PDF](https://research.nvidia.com/sites/default/files/pubs/2011-09_Interactive-Indirect-Illumination/GIVoxels-pg2011-authors.pdf) | averaged voxels go half transparent; leaking | Opened |
| Olsson, Billeter, Assarsson, *Clustered Deferred and Forward Shading*, HPG 2012 | exponential depth slices | Not opened (403) |

## Sky, fog, clouds, precision, marching

| Source | Used for | Verdict |
|---|---|---|
| Sébastien Hillaire, *A Scalable and Production Ready Sky and Atmosphere Rendering Technique*, EGSR 2020, [PDF](https://sebh.github.io/publications/egsr2020.pdf) | radii; LUT sizes, steps and timings (GTX 1080, iPhone 6s); aerial 32 slices over 32 km; non-linear latitude; isotropy and hue limits | Opened |
| Sébastien Hillaire, *Physically Based and Unified Volumetric Rendering in Frostbite*, SIGGRAPH 2015 | froxels, energy-conserving integration | Not opened (404; the course page links only a 158 MB deck) |
| Bart Wronski, *Volumetric Fog*, SIGGRAPH 2014, [PDF](https://bartwronski.com/wp-content/uploads/2014/08/bwronski_volumetric_fog_siggraph2014.pdf) | 160 × 90 × 64 / 128; exponential depth; 1.1 ms; low-pass removes flicker | Opened |
| Andrew Schneider, *The Real-time Volumetric Cloudscapes of Horizon Zero Dawn*, SIGGRAPH 2015, [PDF](http://advances.realtimerendering.com/s2015/The%20Real-time%20Volumetric%20Cloudscapes%20of%20Horizon%20-%20Zero%20Dawn%20-%20ARTR.pdf) | noise sizes; altitudes; 64–128 samples, 6 light samples; powder; ~20 ms then 1/16 a frame | Opened |
| Iñigo Quilez, [fog](https://iquilezles.org/articles/fog/), [normals for an SDF](https://iquilezles.org/articles/normalsSDF/), [raymarching SDFs](https://iquilezles.org/articles/raymarchingdf/) | analytic height fog; sun-tinted fog; separate extinction and in-scatter; tetrahedron normals | Opened (fetcher) |
| Pharr, Jakob, Humphreys, *Physically Based Rendering* 4th ed., [Managing Rounding Error](https://pbr-book.org/4ed/Shapes/Managing_Rounding_Error) | f32 spacing 2^(e−23) | Opened |
| Amanatides and Woo, *A Fast Voxel Traversal Algorithm for Ray Tracing*, 1987, [PDF](http://www.cse.yorku.ca/~amana/research/grid.pdf) | tMax and tDelta; two comparisons and one addition a step (2D) | Opened |

## Arithmetic, not sources

The depth-step figures (d² × 6e-8 cells), the f32 spacing at our coordinates, the linear values of our hex colours
and the level-of-detail pixel sizes are computed in the skill from the code's constants, and each states its inputs.
