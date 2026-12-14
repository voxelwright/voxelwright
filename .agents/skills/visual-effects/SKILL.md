---
name: visual-effects
description: How Voxelwright's engine makes things that flare, fly, billow and fade over its world (GPU and CPU particles, sparks and debris crumbs, puffs, smoke on a grid, explosion billows and flame tongues, rain, tyre tracks, road marks and scorch, screen effects and camera shake), as a discipline (one clock with pause, slow motion and rewind, units and gravity shared with the world, fill rate and overdraw, premultiplied blending, soft intersections, sorting, effects under TAA, HDR values and bloom, effects lighting and lit by the world, shape over time and readability, budgets and eviction, flashes and motion comfort, and effects in a shared world), with the root mistakes that grow into chains of bugs and a review rubric. Load before writing, tuning or reviewing engine/page's crumbs, puffs, smoke-grid, billows, gpu-particles, combat-tools, cleave, rewind, tracks, under, marks, cockpit, or the effects and PostFx parts of glow, grass, water and main.
---

# Visual effects

Version 1, 2026-12-01 (#357, #304). A discipline skill: what makes effects cheap, stable, readable and honest,
not a particle library's API. How the frame around them is lit, depth-tested, anti-aliased and tone-mapped is in
`rendering` (read its facts before changing an effect's blending or depth). WebGPU traps and timing are in
`raw-webgpu`; per-frame allocations and uploads in `performance`; rubble's physics in `rigid-bodies`; fixed steps
and float hygiene in `simulation-numerics`; the look loop in `ui-craft`; sounds that go with effects in
`game-sound`. Fire's simulation (`engine/core/src/fire.rs`) belongs to the core lanes (#353): only how the page
draws it is in scope here.

Every number comes from a source that was opened and is listed in [sources.md](sources.md), or from our code as of
the date above. Depth lives in `references/`; read only what the task needs:

- [references/facts.md](references/facts.md): what no single effect file tells you: the systems and how they are
  fed, where each draws relative to the others, which clock each runs on, light and brightness against bloom, state
  that outlives an effect, and what is unused. **Read this first**, then the code.
- [references/particles.md](references/particles.md): fill rate, blending, soft particles, sorting, TAA, budgets,
  GPU simulation, collisions.
- [references/smoke-and-fire.md](references/smoke-and-fire.md): grids and stable fluids, billows, explosions as
  shapes over time, fire's look, light from effects.
- [references/marks-and-screen.md](references/marks-and-screen.md): decals and marks, rain, screen effects, camera
  shake, flashes and comfort.

## Not a rulebook

Games ship effects with art tools, flipbooks and hand-tuned curves; we build ours in code, in a browser, often by
agents. What studios and papers do is evidence, not law. Each rule says what breaking it costs and when it does not
apply to us. To challenge one, show the case in our code and change this file. What does not bend: blending maths,
the cost of shading a pixel many times, units, and a person's eyes (flash thresholds).

## Our ground truth (detail in references/facts.md)

- **Units.** 1 cell = 10 cm; `G = 98` cells/s²; effects step on frame time `dt ≤ 0.1` s, not the physics step.
- **Systems.** Crumbs on GPU compute (16,384); puffs on the CPU, sorted (3,072 in all, of which up to 384 come from a 32³ smoke grid);
  billows as icospheres whose every pose is a function of age (8 blasts); combat primitives (8,192); tracks,
  under-car shadows, analytic road marks in the march, grass masks, rain after the tone map. `gpu-particles.ts`'s
  65,536-particle system is never called by the page (only by a test).
- **Compositing.** All before TAA in linear HDR, except rain. Mixed premultiplied and straight alpha. Puffs and
  combat fade softly against depth by hand; billows do not. No effect writes a motion vector or reactive mask.
- **Time.** Effects run on the world clock (`dt × worldRate` and rewind's `clock − born`, #452): fire/spray/gather/rain
  and car smoke scale with `worldRate` and stop when frozen; billows and puffs age and rewind together on `setClock`,
  and letting go prunes future effects. Weather, cleave, and rewind itself step on raw `dt`; water, clouds, marine fog,
  froxels, and spell visuals use wall-clock seconds.
- **Budgets.** Fixed caps, the same on a phone as on a desktop; overflow overwrites the oldest. No readbacks.
- **Shared world.** Effects are local to each page, spawned from the world's records; gameplay reads none of them.

## Rules

1. **Effects are cosmetic and told, never decided.** An effect is spawned from a fact the world already decided
   (a burst, a break, a fire) and nothing in play reads it back. *Broken:* a client-side particle that damages,
   blocks or triggers diverges between players and between a fast and a slow device; an NPC that reacts to a
   page-local list reacts differently on each screen. *Spot:* gameplay reading `shocks`, puff positions, crumb
   bounces or anything from `cleave.step` beyond its own weapon state. *Does not apply:* a page alone offline, which
   is its own world.

2. **One clock per effect, the world's, and spawn on the clock that ages.** Pause, slow motion and rewind must
   change spawning, motion and ageing together. *Broken:* frozen time piles up fire puffs that never age, then they
   all burst at once; rewind runs billows backward while puffs beside them hang; an effect on wall-clock seconds
   keeps moving in a stopped world. *Spot:* a `step(dt)` or spawner fed raw `dt` (`smoke.flame`, `smoke.spray`,
   `gathering.step`), `performance.now()` in an effect, a lifetime decremented when `dt` is 0. *Does not apply:*
   UI-like effects that are meant to run while the world is stopped (the rewind's own look), if they say so.

3. **Rates per second, frame-rate independent, with a ceiling.** Spawn counts, drag, decay and cooling are per
   second: `exp(−k·dt)` or a clamped linear step, never a constant per frame. *Broken:* smoke twice as dense at 120 Hz
   as at 60; a long frame (a tab switch, a phone hitch) teleports sparks through floors or empties the sky.
   *Spot:* `*= 0.98` in a step; `1 − k·dt` with no `max(0, ·)`; spawn loops counted per frame. *Does not apply:*
   billows, which are pure functions of age. The step-level rules are in `simulation-numerics`.

4. **Effects share the world's units; a different gravity is named.** Things that fall in the world fall at
   `G = 98` cells/s². Hot sparks and embers may fall slower (drag, updraft), but that is a stated effect, not a
   second gravity. *Broken:* debris from a blast lands later than the rubble beside it; a tuned constant (72, −48,
   98.1) spreads into new code and nobody knows which is right. *Spot:* a literal near 98, 9.8 or 9.81 in an effect.
   *Does not apply:* smoke and flame, which rise by buoyancy.

5. **Overdraw is the cost; budget screen coverage, not particle count.** "Particle systems often consume large
   amounts of overdraw and fill rate" (Cantlay, GPU Gems 3). Drawing the particles of a 1600 × 1200 frame at a quarter
   of its width and height took that demo from 25 to 61 fps; AMD's tiled renderer cut a smoke view from 27.3 to 6.2 ms
   (Thomas 2014). *Broken:* a single smoke column filling the screen near the eye costs more than 10,000 crumbs far
   away, and drops a phone's frame. *Spot:* large soft quads at render size with no limit on how much of the screen
   they cover; a new emitter that can spawn at the camera. *Does not apply:* opaque, depth-writing crumbs, which
   are vertex-bound.

6. **Premultiplied alpha everywhere.** `src + dst·(1 − src.a)` is "a superset of both conventional and additive
   blending": alpha 0 adds light, alpha 1 covers, and both can share one pass and one sort (Hargreaves). Filtering
   and downsampling are correct only in premultiplied form. *Broken:* dark or bright fringes when textures filter or
   an effect is drawn at lower resolution; additive and alpha effects that cannot be sorted together pop as they
   cross. *Spot:* `src-alpha / one-minus-src-alpha` (billows, tracks, the cleave ribbon). *Does not apply:* opaque
   effects and pure multiplies (`under`).

7. **Soft where it meets the world, and depth read the way it was written.** Flat sprites "produce artifacts –
   unnaturally sharp edges – where they intersect" geometry; fade by the depth difference, and keep the fade curve
   continuous (Lorach 2007). *Broken:* hard lines where smoke meets a wall or the road; a fade computed from the
   wrong depth convention (standard-Z formula on the unified reversed-Z `depth32float` buffer) leaves halos against towers; depth read across the whole
   allocated texture instead of the active sub-rectangle (`uvScale`) puts every bounce in the wrong place (crumbs
   until #467). *Spot:* a blended effect that neither fades nor writes depth (billows); a new reader of `to.depth` (rule 4
   of `rendering`); `textureDimensions` on a render target. *Does not apply:*
   solid, depth-writing effects.

8. **Order is a choice: sort within a pass, and know the order between passes.** Puffs are sorted, combat is not,
   and passes draw in a fixed order: billows, then puffs, then combat, then fog. *Broken:* a puff behind a billow
   draws over it because billows write no depth; smoke switches from dark to light as two particles cross. McGuire
   and Bavoil: with an exact sort, a dark smoke particle passing a light one makes pixels "instantly switch from dark
   to light", and "an accurate rendering of the poor model is undesirable"; a blended order-independent method gives
   a temporally coherent result. *Spot:* a new translucent effect in its own pass; ask what it draws over and what
   draws over it. *Does not apply:* additive-only effects, which commute.

9. **Every effect tells TAA what it is.** Karis: "Motion without correct velocity will smear"; translucency "is a
   poor fit for temporal"; Unreal lowers feedback where translucent effects draw, but "need >0 feedback to prevent
   visible jittering". FSR 2 asks for a reactive mask for "particles, or alpha-blended objects which do not write
   depth or motion vectors". Ours: none. *Broken:* fast sparks and tracers leave ghost trails as the camera turns;
   puffs smear along the motion of the wall behind them. The comments in `taa.ts` claim puffs and water are excluded;
   they are not. *Spot:* a blended effect drawn before TAA with no depth write. *Does not apply:* effects drawn after
   TAA, which then shimmer instead.

10. **HDR values mean something; save the peak for the moment that matters.** With fixed exposure, a value is a
    brightness on screen; above the bloom threshold it glows. A Riot style-guide summary: keep the highest value
    "strictly for the instantaneous primary flash" and peak "within the first quarter of the effect's lifespan".
    *Broken:* sparks clamped to 1.0 never glow (crumbs until #467, below a day threshold of 2.35); everything at peak value
    turns a fight into a white screen and hides the enemy. *Spot:* `clamp(.., 1.0)` on emissive; new emissive
    literals with no comparison to fire (9.2) and the bloom threshold. *Does not apply:* smoke, which should not glow.

11. **Light goes both ways: effects that glow light the world, effects in shadow are dark.** A blast lights the
    street around it; smoke in the shadow of a building is darker than in the sun. *Broken:* billows and crumbs glow
    the same in shadow and in sun; a fireball's light outlives or never matches its visible fire (lights only above
    heat 0.16, at most 6). *Spot:* a new emissive effect without a light, or a lit effect that ignores `sunlit` and
    local lights. *Does not apply:* tiny or brief effects below what a light would show; budget the lights per
    preset (3, 8, 14).

12. **Shape over time is the effect.** Anticipation, impact and dissipation; the peak early, the fade clean so the
    ground reads again (Riot summary); shape, colour, timing, scale and contrast are how effects inform play (Gil).
    Effects that are a pure function of age (billows) are deterministic, rewindable and testable. *Broken:* linear
    fades read as mush; an effect without a clear end lingers over gameplay; a simulation-only effect cannot be
    rewound or reproduced in a check. *Spot:* lifetimes and curves chosen without a look beside a reference.
    *Does not apply:* ambient effects (rain, mist), which have no impact.

13. **Every pool has a budget per tier, an eviction rule and no surprises.** Caps are fixed today, the same on a
    phone whose browser tab dies at 2 GB (`webkit-footprint`, #255) as on a desktop. Overwriting the oldest pops something the player may be looking
    at. *Broken:* a phone that runs out of fill rate or memory in a big blast; the most visible debris vanishes
    because it was spawned first. *Spot:* a new emitter with no cap; a cap not read from `BUDGET`; eviction that
    ignores distance and size. *Does not apply:* pools that never fill in play, if a check proves it.

14. **Know whether you are building a fluid or a flow.** Stam's semi-Lagrangian advection is "unconditionally
    stable" but "the flow tends to dampen too rapidly"; vorticity confinement `f = ε h (N × ω)` puts the lost swirl
    back (Fedkiw, Stam, Jensen). A projection with few pressure iterations leaves divergence, so smoke compresses or
    vanishes. Ours advects density and temperature but not velocity, with 3 warm-started SOR iterations. *Broken:*
    smoke that slides as a sheet, pools that drain, swirls that never form. *Spot:* changes to the grid's
    iterations, damping or advection. *Does not apply:* if the look is right at the budget, a flow field is fine;
    say that it is one.

15. **Marks belong to the surface and have a lifetime.** Road marks shaded in the march with footprint filtering
    are correct by construction. Scorch and flattening clear on reset or realm leave (`grass.clear`), the blast bend expands (~300 cells/s) and decays over ~1 s on the world's clock, tracks live 18 s.
    *Broken:* marks z-fight or float when drawn as geometry over the world; persistent marks pile up in memory or
    differ between players. *Spot:* a new mark drawn as a quad near a surface; a mark state with no decay or cap.
    *Does not apply:* marks the world keeps as cells (fire chars cells), which the world owns.

16. **Screen effects respect eyes and stomachs.** No more than three flashes in any one second over a large area
    (WCAG 2.3.1: a general flash is a 10 % change of relative luminance where the darker state is under 0.80; the
    area is 25 % of any 10° of the visual field). Camera shake from a decaying "trauma" raised to a power, sampled
    from smooth noise, not random per frame (Eiserloh's approach as implemented by Bevy: "Camera shakes don't feel
    punchy when they go up linearly, so we use an exponent of 2.0"). *Broken:* strobing blasts or muzzle flashes;
    shake that jitters like noise; aim thrown off by a shake that moves the view. *Spot:* repeated full-screen
    `white`, `blaze` or `ink`; shake from `Math.random()`. *Does not apply:* tiny flashes under the area limit.

17. **Name what runs.** `createGpuParticles`, the `hole` effect, cleave's
    `shake` and `exportBitmask` are unused by the page (some only by tests); comments claim puffs skip TAA. *Broken:*
    builders extend dead code or tune for behaviour that is not there. *Spot:* find the call site of anything a
    comment promises. *Does not apply:* code marked as not wired.

## Review rubric

This rubric is a floor, not the list of what to look for. Reviewers handed a list in batch 1 found fewer defects
than those who read the code freely (#304, status of 2026-12-01: 8 to 10 against 13 and 14). Read the effect, its spawner and its draw call in `main/frame-overlays.ts` / `main/frame-post-fx.ts` / `main/frame-scene.ts` first, then check
at least:

1. **Units and clocks.** Every rate, lifetime and acceleration in cells and seconds; which of the four clocks
   drives spawning, motion and ageing; what pause, slow motion and rewind do to it.
2. **Rules 1, 2, 3, 4.** Who spawns it (a world record or the page), what reads it, and whether it behaves the same at
   30, 60 and 120 fps and after a 100 ms hitch.
3. **Rules 5 to 9.** Screen coverage at its worst; blend mode; depth read or written and how it is decoded; where it
   sits in the draw order and what crosses it; what TAA does with its pixels.
4. **Rules 10, 11.** Its HDR values against the bloom threshold and fire; whether it casts light and receives
   shadow and local light.
5. **Rules 12, 13.** Its curve over its life; its cap per tier and what is evicted first.
6. **Rules 14 to 16.** For smoke, the solver's real behaviour; for marks, their surface and decay; for screen
   effects, flashes per second, area and shake source.
7. **Rule 17.** Every promise in a comment or PR: its call site.
8. Look, if it is visible: full-size frames, before and after, the same camera, in motion as well as still (a still
   frame hides ghosting). Allocations and uploads in hot paths belong to `performance`.

Report each finding as `file` and symbol, the class, the rule, the evidence (quote the line), what a player would
see and when, the smallest fix, and how sure you are. Classes:

- **bug**: wrong now, visible or measurable in play.
- **chain risk**: works now, and breaks with the next effect, a phone, a shared world, slow motion or rewind.
- **design choice**: a deliberate simplification worth revisiting; name what would replace it.

A finding you could not tie to a line is a question, not a finding.
