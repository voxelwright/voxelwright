# HANDOFF — Style C 2B night (#1117)

Branch `feature/1117-style-c-night` (from `origin/main` af8c55a). Opus 30-minute box, 2026-12-09. Sonnet finishes.

## Defects: cause and evidence

1. **Sky near-black.** At night (`dayFade` 0) `skyBasePhys` returns the analytic `skyBase` alone, and that is
   `mix(g.skyHorizon, g.skyZenith)` from `march.ts` `colours()`: zenith `[0.006, 0.01, 0.03]`, horizon `dark`
   `[0.03, 0.045, 0.085]`. Style C's day controls never reach it (`skyDayFade` is 0 at night). Rain pulls both
   85% toward a neutral grey (`wet()`), so the rain sky is grey (main 38,38,40).
   Evidence: main's night sky crop is 9,15,30, and the plates are 7,20,64 (W-02, NR-02, NR-04).
2. **Street, facades and car crushed.** The night ambient is the `lightFill` colour (`colours()` slot 2,
   `[0.19,0.28,0.5] × some 0.42`), which also feeds the voxel GI's sky (`giSkyZenithBuf = f[lb+4..6]`), plus the WGSL
   `nightFill()` (`march.ts:573`) and `GI_FLOOR` 0.042. Main's low frame: luma p25 8.2 and 44% crushed (luma < 16).
   Plates: p25 42–58, crushed ≤ 0.047.
3. **Pale windows.** `windowGlow` tints are already warm (1.0, 0.64–0.84, 0.30–0.58), yet a near pane crop in
   main's clear night reads 200,194,174. Its max is 226, so it **does not clip**. The cause is probably not the tint
   or the tone mapper: something grey is added on top of the pane (glass reflection or env spec of the
   lamp-lit street, or `nightPanePattern`). **Not proven.** See step 3.

## Changed (all behind `?style=c`; off is bit-identical: `style-flag.mjs` 16 passed)

- `style.ts`: four night keys in `SkyControls`: `nightZenith`, `nightHorizon`, `nightFill`, `nightOvercast`.
  Defaults equal main's constants. Style C: zenith `[0.008,0.018,0.12]`, horizon `[0.06,0.05,0.16]`, fill 3.5,
  overcast `[0.16,0.26,0.62]`. They are live through `engine.style.setSky({...})`, because `invalidateEnvProbe` now re-runs `colours()`.
- `march.ts` `colours()`: night zenith, horizon, fill and overcast are weighted by `(1 - day/0.35)²`, so golden hour
  is untouched.
- `march-shade.ts`: `windowGlow` wraps `windowGlowRaw`. Under Style C, warm panes are multiplied by
  `WINDOW_AMBER (1,0.70,0.38)` and `WINDOW_POWER 0.7`; cool panes are left alone. These are compile-time constants, not live.
- `style-c-sky.mjs --night`: sky cobalt-indigo floor, low-frame p25 and crushed share, lamp-pool span (p98−p25), warm share of
  bright pixels. Bounds come from the plates (table in the file). `--self-check` passes the plates and fails both main
  frames on all four checks.
- `guide/engine-page.md`: one paragraph.

## Results so far

Run `p2b-1` (`~/.cache/vw-style-c/shots/p2b-1/`), commit 2 values, fill 2.2, `WINDOW_AMBER` (1,0.8,0.52) at full power:
- clear-r2: **sky passes** (18,18,60, hue 241; main 9,15,30). Fails: p25 14.1 (main 8.2), crushed 0.395 (main 0.44),
  pool span 84, warm 0.222 (main 0.103, bound 0.24).
- rain-r2: **sky passes** (23,31,60, hue 226; main 42,44,49), **warm passes** 0.514 (main 0.039), crushed passes 0.062.
  Fails: p25 32.6 (≥ 36), pool span 75.
- So the sky is fixed and windows have moved. The ambient lift is small, and the whole-frame floor bounds are probably not reachable
  without Phase 3 light (see step 2c).
Run `p2b-2` (`~/.cache/vw-style-c/shots/p2b-2*`, head b9717906, fill 3.5, dimmer panes) was still capturing at handoff:
night ×2 repeats, then switch-off night-clear-car (`p2b-2-off`), then style=c hill-day-car (`p2b-2-hill`).

## Next steps for Sonnet (in order)

1. When `p2b-2` finishes, run `node engine/test/style-c-sky.mjs --png <f> --night` on each `p2b-2/night-*-r?.png`,
   `--png p2b-2-hill/hill-day-car.png --car`. Compare `p2b-2-off/night-clear-car.png` with
   `baseline-main/night-clear-car.png`: the sky patch and p25 must match within the repeat spread.
2. **Ambient (largest gap).** Expect p25 to stay far below 36. Asphalt albedo is low, so a fill multiplier lifts it
   slowly, and the plates' whole-frame p25 includes neon and bright cars (Phase 3). Do this, in this order:
   (a) Live sweep with `game_session_spawn` + `game_eval`: `engine.style.setSky({ nightFill: 3.5 → 6 })`. Read the luma of
   a shadowed facade and the road outside the lamp pools with `game_frame`.
   (b) If the fill saturates, try the WGSL `nightFill()` and `GI_FLOOR` constants in `march.ts`, gated with a
   `${STYLE_C ? … : …}` constant like `WINDOW_AMBER`.
   (c) **Replace the whole-frame p25/crushed with named patches**: shadowed facade, road outside pools, car body. Add
   them to `style-c-anchors.mjs` night anchors, measure matching crops on W-02/NR-02/NR-04, and set the bounds from those.
   This is what the brief asks for. The whole-frame bound is not like-for-like.
   Keep the pool-span check: lamp pools must not go flat.
3. **Windows.** Use `game_pick` on a pane in night-clear-car (the cream panes at frame ≈ x 1120–1240, y 330–440 of
   3384×1289) and read `ci`. Then toggle passes with `engine.off` (reflections, `envSpec`). If a reflection layer is the
   grey, damp it on lit panes under Style C instead of pushing the tint. Panes in the far tower (rain frame) are drawn by
   `far.ts`, which is another lane's (#1101) file; leave them and note it in the PR.
4. If `day` at the golden-hour anchor is < 0.35 the night weight leaks. Check with
   `engine.march`/`shown.day` on that anchor or capture `golden-hour` under style=c and run `--golden`.
5. Re-capture with the brief's command (`--repeat 2`), run `--night` on all frames, embed the frames in the PR, then
   ask for a cold look (not the builder) before marking ready.
6. `bay.rs` was not touched; `node engine/core/build.mjs` kept the existing fast wasm build.
