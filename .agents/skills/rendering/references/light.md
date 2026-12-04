# Light: scale, exposure, tone, materials, shadows, AO, GI and many lights

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md).

## Scale and exposure

- Filament works in photometric units throughout: a midday sun "illuminance set to 110,000 lx"; its table gives the
  sun at 100,000 lx at 10 am, 105,000 at noon and 81,000 at 5:30 pm, and the sky at 20,000, 25,000 and 9,000 lx.
  Exposure is `1 / (2^EV100 × 1.2)`. Point lights are in lumens, with intensity `I = Φ / 4π` in candela.
- Karis (UE4, 2013) "adopted a physically accurate inverse-square falloff and switched to the photometric
  brightness unit of lumens".
- We have neither: exposure is a fixed blend of 1.08 by day and 0.70 by night, and each light is a tuned number.
  That works while one person tunes everything against the same exposure. It breaks when (a) a pass is added with
  its own multiplier, (b) someone adds eye adaptation, or (c) a light must look right both by day and by night,
  because no single number does both under fixed exposure. If physical units come, they come for every source at
  once, with the exposure.

## Tone mapping and colour

- AgX is available on `?tonemap=agx`; the Blender 4.0 release notes (read as a search summary, not opened) describe it as
  handling over-exposed areas better than Filmic, with bright colours moving toward white. Ours applies it in
  `glow.ts` and then a saturation and S-curve grade in display space.
- Hex colours are decoded with a 2.2 power, close to but not the sRGB curve; fine for albedo, visible in very dark
  values. Lagarde (2011) notes that "the middle grey is not 128,128,128 but 187,187,187" in sRGB.
- An 8-bit output without dither bands in slow gradients. Wronski (2016) defines dithering as noise added "to
  prevent large-scale / low resolution errors that come from quantization", and shows white noise trading banding for
  low-frequency noise, which blue noise fixes.

## BRDF and materials

- Filament's model: "a GGX normal distribution function, a Smith-GGX height-correlated visibility function, and a
  Schlick Fresnel function". UE4 uses `α = roughness²` and Schlick's G with
  `k = (roughness + 1)² / 8` for analytic lights and `k = α/2` for image-based light. Ours matches Filament's terms.
- Energy: single-scattering GGX "can cause a loss of energy at high roughness", which "appears to darken rough
  materials", metals most (Filament). Our `specEnergy` term is a local approximation; check rough metal against a
  photograph before trusting it.
- Ranges:

  | Quantity | Range | Source |
  |---|---|---|
  | Dielectric F0 | 0.02 to 0.05; 0.04 if unknown | Lagarde; Filament: "4% reflectance" default |
  | Water F0 | 0.02 (n = 1.33) | Lagarde 0.0204; Filament 2 % |
  | Glass, plastic F0 | 0.04 to 0.05 | Filament |
  | Non-metal albedo | 50 to 240 sRGB (30 to 240 tolerant) | Filament, Lagarde |
  | Metal colour | 170 to 255 sRGB; iron 0.77, aluminium 0.91 (sRGB values; about 0.56 and 0.81 linear) | Filament |
  | Asphalt | 0.04 fresh, 0.12 worn (linear) | Lagarde |
  | Concrete, new | 0.55 | Lagarde |
  | Green grass | 0.25 | Lagarde |
  | Snow | 0.80 to 0.90 | Lagarde |

  Lagarde adds that a diffuse colour "should be a little less than provided value which includes some specular".
- What makes a material read as itself is mostly not its albedo but what changes with angle and scale: glass is its
  Fresnel and what it reflects; wet asphalt is a mirror term that grows at grazing angles; brick is courses and
  mortar below a cell (`PAINT`); metal is coloured reflection and no diffuse. Judge it at three distances and two sun
  heights, beside a photograph.
- Specular aliasing. Filament notes that roughness clamping "has the added benefit of correcting specular
  aliasing", Frostbite clamping to 0.045. Tokuyoshi and Kaplanyan (2019): with one sample per pixel, highlights
  smaller than a pixel give "high-intensity speckles" and TAA then removes them, "changing the material
  appearance". The fix is to widen roughness by the pixel's footprint (NDF filtering), not only to clamp.

## Shadows

- Microsoft's shadow-map notes: acne "occurs when the shadow map quantizes the depth over an entire texel"; Peter
  Panning "results when the depth offset used is too large"; slope-scaled bias lifts steep faces more; shimmering
  edges come from a projection "recalculated every time the camera moves", fixed by rounding its bounds "to pixel
  size increments". Fitting the frustum tightly to the scene each frame "can change the size of the light camera's
  projection from frame to frame", undoing the snapping.
- MJP: snapping to texel increments makes the stability "a net win despite the reduced effective shadow map
  resolution"; normal-offset receivers shift where shadows fall.
- Ours: sun maps for the cells (a texel is a cell; stable by construction), plus two snapped cascades for cars and
  people. Check casters and receivers as a matrix; today only the march receives, and only pieces and people cast.

## AO and GI

- GTAO: "0.5 ms on a PS4 at 1080p (for a standard halfres occlusion buffer)"; a thickness heuristic stops thin
  objects from occluding like walls; a cubic fit gives multi-bounce AO from albedo. Ours: half size, 2 slices,
  3 steps, multi-bounce on, no own history.
- Voxel GI leaks. Crassin (2011): averaging a half-filled 2 × 2 × 2 block makes it half transparent, and "this
  under-estimation of the opacity and the wrong mix of materials can cause undesirable light leaking for large
  cones". Our cascades are 0.8, 3.2 and 12.8 m: a single-cell wall is far thinner than any of them. Our header
  claims directional mip-0 radiance for "zero thin-wall light leaking"; check it indoors before believing it.
- Feedback below 1 keeps multi-bounce finite; the closer to 1, the longer stale light lingers after an edit.

## Many lights

- Karis's falloff: `saturate(1 − (d/R)⁴)² / (d² + 1)`. "The 1 in the denominator is there to prevent the function
  exploding at distances close to the light source." The window leaves most of the light unchanged and means
  "modifying a light's radius doesn't change its effective brightness". Filament: `I / max(d², 0.01²) · ⟨1 − d⁴/r⁴⟩²`;
  "the illuminance of a light should smoothly reach zero at the limit defined by the influence radius".
- ReSTIR (Bitterli 2020) samples 32 initial candidates, reuses 5 random neighbours "in a 30-pixel radius" (3 for the
  unbiased form) because "deterministically selected neighbors ... lead to distracting artifacts". Ours: 12
  candidates, 3 neighbours within 10 pixels, at half size.
- Our two live falloffs agree only through a CPU-side `dHalf²` scale (see facts); one shared WGSL function would
  remove the coupling, and the unused GGX helper has a third shape.
