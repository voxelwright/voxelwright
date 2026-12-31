# Dynamic resolution: engine patterns and ours

Read before changing `engine/page/res-governor.ts`, its wiring in `features/pacing.ts` and `games/voxels-world/places/sf/main/graphics-settings.ts`, or tier `minRenderScale`/`maxRenderScale`/`qualityRenderScale` (`engine/page/bay/budgets.ts`).

## What engine references say

- **Signal is GPU time, not the frame interval.** Unreal adjusts primary screen percentage from previous frames' GPU workload [UE-DR]. Intel uses inner GPU frame time excluding present, because under VSync wall interval only reads the refresh cadence [Intel]. Unity HDRP averages `FrameTimingManager` GPU frame time and skips 0 readings as invalid [HDRP].
- **Headroom.** Unreal `r.DynamicRes.TargetedGPUHeadRoomPercentage` = 10% of `FrameTimeBudget` [UE-cvars]. HDRP aims at the full frame with no margin [HDRP].
- **Reaction and hysteresis.** Unreal uses a 16-frame exponentially weighted history (0.9 per frame), waits at least 8 frames between changes (`MinResolutionChangePeriod`, avoiding TAA sample interference), panic-drops after 2 consecutive over-budget frames (`MaxConsecutiveOverBudgetGPUFrameCount`), and amortizes increases [UE-DR, UE-cvars]. HDRP decides on 15-frame averages: drops after 4 over-budget windows by half the range, raises after 8 under-budget windows by a fifth, resetting the counter on reversal [HDRP]. Intel ignores frames where CPU frame time dominates GPU time [Intel].
- **Temporal upscaling.** FSR2 allocates at `maxRenderSize` and accepts per-frame `renderSize` without recreating targets; its jitter phase count scales as `ceil(8 * n^2)` for upscale ratio `n`, and `reset` is for camera cuts only [FSR2]. Unreal TSR/TAAU accept per-frame primary screen-percentage changes while keeping secondary screen percentage fixed [UE-DR, UE-TSR].
- **Ordered pass shedding.** HDRP scales volumetric clouds and disables ray tracing / SSGI before collapsing image resolution [HDRP-global]; Intel lists particles, shadow-map resolution, motion-blur samples, and pixel-size LOD as complementary knobs [Intel].
- **Player-facing control.** Standard PC controls expose Dynamic Resolution Scaling as OFF or paired with a target frame rate (30/60/Max), working alongside an upscaler preset rather than silently overriding OFF.

## What ours does (`engine/page/res-governor.ts`)

| Choice | Current design (`#1598` Crisp Resolution First) | Rationale |
|---|---|---|
| Signal (discrete / ordered GPUs: NVIDIA, AMD, Intel) | Whole-frame GPU cost (`gpu-frame-cost.ts`) stamped across passes and read 2 of 3 frames; fits scale²-dependent share (`grow`) from pairs around scale changes. Falls back to intervals if readings pause > 90 frames. | Single-pass clocks miss fixed output-size work; short-window fits avoid scene-complexity correlation bias. |
| Signal (tile-based / unclocked: Apple, Safari, phones) | Late rAF intervals caused by the GPU (excluding intervals where main-thread work or a long task exceeded 85% of the frame, and excluding world-arrival frames). | Tile-based GPUs overlap pass spans and iOS `timestamp-query` is untrusted (`raw-webgpu`). |
| Aim & smoothing | 85% of frame budget (`GOVERNOR_DEFAULTS.aimShare`), 0.2 EMA weight per reading, 1.5× outlier holdback until a second agrees, panic drop after 2 over-budget readings, 8-frame minimum change period, 5% `dropBand`. | Matches UE headroom + 5% compositor/copy margin; prevents scale oscillation on single-frame noise. |
| Crisp resolution range (`#1598`) | Desktop / iGPU / Ultra / XR: `0.80–1.0`; tablet: `0.80–0.85`; phone: `0.90–1.0` (`0.95` floor on phone `med` over its 1.44M px cap -> 1.30–1.44M px + RCAS; 1.36–1.68M px on phone `high`/`ultra` at 2× Retina). Never drops to blurry `0.5x` mush. | Crisp Resolution First: shed optional passes before reducing resolution, and keep internal resolution sharp. |
| Quality steps (`QUALITY_STEPS`, `shedFirst: true`) | 1. froxel fog every other frame; 2. GI cascades over 16 frames (not 8); 3. lean far GI cascades; 4. half sun shadow-tile share; 5. clustered lights budget; 6. ReSTIR-DI off; 7. voxel GI off. `activeStepMask` skips steps already disabled on `med`/`min`. | Optional passes shed **first** under sustained load before render scale drops toward the crisp floor; render scale recovers to ceiling **before** shed passes restore in reverse order. Each step is a dispatch/uniform toggle with zero pipeline compiles. |
| Whole-fraction refresh lock | When the floor plus all shed steps still misses > 15% of frames on the slow average, `FramePacer.hold` steps down to the next whole fraction of the display refresh (e.g. 30 under 60, 40/30 under 120, 41.25/33 under 165) rather than juddering between 1- and 2-refresh gaps; releases when a check visit sees <= 5% late. | Eliminates 1/2-refresh judder while never locking when >= 90% of frames already meet the beat. |
| Player controls | Explicit Dynamic Resolution switch + Frame rate target (30, 60, Max) + upscaler presets (`auto`, `native`, `quality`, `balanced`, `performance`). Selecting a preset with Dynamic Resolution ON sets the governor's ceiling (`max = presetScale`) while keeping pass shedding active; Dynamic Resolution OFF pins `role = 'off'` and is strictly honored across preset changes and reloads. | Prevents presets from silently breaking the governor or overriding explicit player OFF. |

## Sources

- [UE-DR] https://dev.epicgames.com/documentation/en-us/unreal-engine/dynamic-resolution-in-unreal-engine (opened)
- [UE-TSR] https://dev.epicgames.com/documentation/en-us/unreal-engine/temporal-super-resolution-in-unreal-engine (opened)
- [UE-cvars] UE 5.4 `r.DynamicRes.*` cvar documentation (opened; `ChangePercentageThreshold` 2% and `IncreaseAmortizationBlendFactor` 0.9 are *recall*)
- [HDRP] Unity `HDDynamicResolution.cs` (opened)
- [HDRP-global] Unity `GlobalDynamicResolutionSettings.cs` (opened)
- [Intel] Binks, "Dynamic Resolution Rendering" (2011), https://www.gamedeveloper.com/business/sponsored-feature-dynamic-resolution-rendering (opened)
- [FSR2] AMD FidelityFX FSR2 `README.md` and `ffx_fsr2.h` (opened)
