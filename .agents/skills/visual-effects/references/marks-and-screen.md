# Marks, rain, screen effects, shake and flashes

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md).

## Marks and decals

- The best mark is shaded as part of the surface. `marks.ts` does this: each pixel on the road takes the share of
  its footprint that a mark's band covers, so near lines have a pixel's blur and far ones fade into the road instead
  of breaking into dots. Use the same approach (analytic, footprint-filtered, in the march) for any mark on cells.
- Marks drawn as geometry (tracks' ribbons, `under`'s quads) sit near a surface and need a depth offset or a
  test against the surface below; with standard 24-bit depth the step at 500 m is about 1.5 cells, so far marks
  flicker unless they fade out first.
- Every mark has a lifetime and a cap. Tracks: 18 s, 1,024 segments. Scorch and flattening: clear on reset or realm
  leave (`grass.clear()`), and vanish when the 64 m grass patch scrolls away. Blast bend: expands at ~300 cells/s,
  decays over ~1 s on the world's clock, and clears on reset or realm leave. Decide
  whether a mark is a world fact (then the world owns it as cells or records, the same for every player) or a
  passing effect (then it fades).

## Rain

- Four layers of falling streaks draw after tone mapping to keep moving drops out of temporal history. Each drop
  uses the resolved scene and bloom already sampled by that view. Streaks fade against bright sky and take on
  the colour of nearby lamps. Size them against the resolved picture even when depth runs at a smaller scale.
- Under cover, use the depth seen through the lens to suppress nearby rain and leave lighter distant streaks.
  Wet roads darken, mirror and ripple in the march. Cars have a windscreen canvas with drops and wipers.
- Lightning and thunder do not exist yet. When they come, they are flashes (below).

## Screen effects

- Ours (`glow.ts` `PostFx`): cleave rings, dome, seam and fringe; blast ink, white, blaze and shock ring; rewind's
  desaturation, wave and radial blur; driving's radial and drift blur, chromatic fringe and vignette. `lastFx` runs in three
  stages. Before bloom is added: the driving blurs, the colour fringe, the glass ball, the pale day after a cut, the
  rewind's radial blur and the singularity. After bloom, still in linear HDR: the cut's seam, the hole's ring, the
  desaturation wave and a blast's light. After `tonemapAgX`, on display values: a blast's `ink` and `white`, the
  cleave's gold rings and its beats. A new screen effect must choose its side on purpose: before the tone map it is exposed and compressed
  with the scene; after it, it is not.
- Two copies of the driving blur (`lastRgb`, `lastFx`) with different constants mean driving looks different while
  a spell is on. One function, one set of constants.

## Camera shake

- Eiserloh's GDC 2016 talk (not opened; its ideas as the Bevy example implements them, credited "by Squirrel
  Eiserloh"): shake depends on a "trauma" value between 0 and 1 that "automatically decays over time", raised to a
  power ("Camera shakes don't feel punchy when they go up linearly, so we use an exponent of 2.0"), with offsets from
  smooth noise, and limits on rotation and translation at full trauma.
- Ours: `drive-cam.ts` `shake` on impacts and landings, and cleave's 30 Hz `jolt`. Check that shake is noise, decays,
  is capped, adds rather than replaces between sources, and never moves the point the player aims at.
- Motion comfort: give large shakes, radial blur and roll a switch, and keep them off when a player asks for
  reduced motion.

## Flashes

- WCAG 2.2, success criterion 2.3.1: nothing "flashes more than three times in any one second period", unless the
  flash is below the general and red flash thresholds. A general flash is a pair of opposing changes in relative
  luminance of "10% or more of the maximum relative luminance (1.0)" where the darker image is below 0.80. The area
  limit is "a total of .006 steradians within any 10 degree visual field on the screen (25% of any 10 degree visual
  field on the screen)". WCAG takes a 341 × 256 rectangle on a 1024 × 768 screen as the 10° field, so the limit is a
  quarter of that, about 21,800 pixels at that size.
- Where it bites us: chained blasts, automatic fire, muzzle flashes and lightning, each with a full-screen `white`, `ink` or
  `blaze`. Full-screen `ink` inversions share a 0.5 s wall-clock cooldown across blasts and rewind (`createInkGate` in
  `glow.ts`), skip blasts that are off screen or beyond 120 m (`BLAST_INK_MAX_DIST = 1200` cells), and fall back to
  `blaze` under `prefers-reduced-motion`. Keep small flashes small.
