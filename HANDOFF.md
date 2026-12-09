# #1101 handoff: Style C roofs and towers (Opus box, 2026-12-09)

Delete this file before the PR leaves draft.

## Defect 1: roofs read as snow

**Cause.** Every roof cell takes the baked tint byte instead of roofing's own colour. ROOFING's own colour is dark (`#4a4744`, sRGB 0.29, `engine/page/march.ts` material table), but the bake's roof tints are aerial greys. Census of the 40 densest L0 packs, every sample inside a building outline (5.1 M samples, `cargo test --lib style_c_census::roofs -- --ignored --nocapture` with `VW_STYLE_C_TILES=~/voxelwright/engine/dist-sf/sf/releases/2881…/tiles/0`):

| colour byte | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | hues |
|---|---|---|---|---|---|---|---|---|---|
| share | 12.7% | 11.3% | 13.7% | 15.4% | 17.1% | 13.7% | 8.6% | 5.0% | ~2% |
| sRGB | 0.80 | 0.74 | 0.69 | 0.63 | 0.57 | 0.51 | 0.46 | 0.40 | |

Under a high sun a flat roof in these greys comes out at 208 to 230. Baseline main has the same white roofs, so this is not caused by the #1057 wall boost.

**Fix.** `roof_tint` / `style_c_roof` in `engine/core/src/bay.rs` are applied at the three `kind(ROOFING, …)` sites only. The decoded `tint` vector is not touched, because YARD and road greys read it. Under `?style=c`, colour bytes 1 to 9 map to 6 to 11 in order. Hues, darker greys and own are left alone, and style off is unchanged. The test is `style_c_roofs_are_mid_greys_and_style_off_is_unchanged`.

**Result.** On `skyline-day`, `style-c-city.mjs` roofClipShare goes from 33.4% (old `p2a2f-final`, and also main's baseline) to 13.5%. Sampled roof patches went from 227 to 185 and from 208 to 182.

**Still open.**
- Roofs still render brighter than their grey predicts. A grey-6 roof shows about 185, while pavement (`CONCRETE` grey 5, colour byte 6) shows 133 in the same frame. My pavement sample may have been in shade, so this is unproven. Settle it with `game_pick` on a roof pixel and a sunlit pavement pixel: read kind, normal and lit value. If roofs really are brighter, look at the stuff-14 branch of `paint()` (`march.ts:772`), the bevel and grime paths in `march-shade.ts` (1444, 1498, 1572), and the sun cosine on flat tops. Fix that rather than darkening the tints further.
- Roof edges and parapets stay white. They are probably wall-top trim or cornice (`What::By`, `front()`), not ROOFING. Pick one to check.
- The far city (`far/pack.mjs`, unpacked on the page) is not remapped. Its distant roofs may stay pale.

## Defect 2: downtown towers read as near-black

**Not fixed.** Tower band median luma is 66 in the old frame, the new frame and baseline main.

**Which renderer: the far model's faces** (`engine/page/far.ts`; it draws everything past `?farreach`, default 500 m, and downtown is about 1 km from this camera). Proof: the same capture with `--query "style=c&farreach=0"` (`~/.cache/vw-1101/shots/nofar/skyline-day.png`) draws downtown with coarse cells. The tower patches go from 33,45,64 to 102,105,131 and 72,76,103, and the band luma goes from 66 to 77. The towers are light-to-mid boxes there, some in loud hues from the coarse-wall boost.

The far fragment's colour is `mix(mix(surface, in.rgb, photoFit), st.glass.rgb, pane)` (`far.ts` about line 279):
- `in.rgb` is the baked face colour from `sf/far/pack.mjs`;
- `st.glass` is the pack style's glass colour;
- `pane` is the window share.

One or both of `in.rgb` and `st.glass` is near-black for these towers, or the `photoFit` / `v.light` path darkens them. Settle which by logging those values for a downtown face, or by `game_pick` with the far model on. The lead has cleared `far.ts` and `far/pack.mjs` colour changes behind `?style=c`.

The section below predates this finding: the L0 census and the glass notes describe the near cells, not what draws this camera's towers.

**What is known.**
- Tall L0 buildings (eave − base ≥ 40 m, 530 over all L0 packs) have light walls: CONCRETE greys 2 to 5 (229), brick own (97), and painted plaster. None has a GLASS wall.
- By day, window glass (`window_glass`, `WINDOW_UNLIT` 248) draws with GLASS's own colour `#9fc3d6` and mirror 0.75. What a tower shows is therefore mostly reflection. With the sky turned down under C (`reflectedSkyGain` 0.8), or with the dark march-shade pane path (`march-shade.ts:977`, "a pane the picture draws on a cell that is not glass: dark"), a glass-heavy facade comes out at about 33,45,64.

**Not yet checked** (the advisor's list):
1. Which tier draws downtown in this camera: L0 cells, coarse `walls` (tiles/1, tiles/2), or the far model. `front()` does not run on the coarse or far tiers.
2. The pane block at `march-shade.ts:977` and whether it is what paints these facades.
3. Brick own colour (`#a4553d`) is not dark, so brick is probably not the cause.

**Next steps for the finisher (Sonnet).**
0. Start in `far.ts`. Find which of `in.rgb`, `st.glass`, `pane` and `photoFit` darkens downtown faces, and lift it under the style flag (the page knows it through `style.ts` `c`). The check is that `style-c-city.mjs` towerLuma reaches the bound on `skyline-day` with the far model on. Steps 1 to 3 below are for the near cells only, if any dark tower remains after that.
1. `game_session_spawn` with `?style=c`, go to the skyline-day camera (`ANCHORS` in `engine/test/style-c-anchors.mjs`), and `game_pick` three dark tower pixels (for example display 1130,180 and 1600,190 on a 2000-wide view, × 1.69 for full size). Record kind (material and colour), level and tier.
2. If the facades are glass panes: under `is_style_c` / the page's `c` controls, add one key in `engine/page/style.ts` (your own key only; 2A.3 owns the sky keys). It should raise the pane floor or the glass's diffuse share by day so towers come out mid-value. Stay out of `glow.ts`, `PAINTED`/`HOLDS` and sky-lut.
3. If it is the coarse or far tier, the fix goes where that tier gets its colour (bay.rs coarse `walls`, or `far/pack.mjs` unpack), behind the flag.
4. Re-read both bounds from the day plates, and set `BOUNDS` in `engine/test/style-c-city.mjs` from what you read:
   - towers: the far towers in DR-02 / W-01 and the right half of `baseline-main/skyline-day-vs-plate.png`;
   - roofs: C-00, Russian Hill from above.
   The current bounds (roof clip ≤ 15%, tower luma ≥ 80) are a first reading, not plate-derived. The roof result at 13.5% sits close to its bound.
5. Re-capture with `--repeat 2`:

   ```
   node engine/test/style-c-anchors.mjs --dist ~/.cache/vw-style-c/dist-qa2 --code engine --query "style=c" --only skyline-day,hill-day-car --repeat 2 --out ~/.cache/vw-1101/shots/on
   ```

   That dist has the HMS1 cars; `~/voxelwright/engine/dist-sf` does not. A capture takes about 4 minutes, so give it a timeout of 600 s or more. Then run `node engine/test/style-c-city.mjs --png …` on every frame.
6. Note: the tower band in `style-c-city.mjs` is specific to the skyline-day camera. On hill-day-car it measures street walls (152, passes) and means nothing there.

## Frames
- New (style on, one session): `~/.cache/vw-1101/shots/on/{skyline-day,hill-day-car}-r1.png`. Session 2 was cut off by a tool timeout.
- Switch off: `~/.cache/vw-1101/shots/off/` (this branch) and `~/.cache/vw-1101/shots/off-main/` (origin/main eccd9e5b, same dist). Roof clip 29.7% / 30.1%, tower luma 67 / 67, the same within run noise. `baseline-main` was captured at f7af16c6 with another dist (33.5%).
- Far model off: `~/.cache/vw-1101/shots/nofar/skyline-day.png`.
- Old: `~/.cache/vw-style-c/shots/p2a2f-final/`. Baseline: `~/.cache/vw-style-c/shots/baseline-main/`.
