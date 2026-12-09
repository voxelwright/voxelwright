# Dynamic resolution: how shipped engines govern it, and ours

Version 2, 2026-12-08 (#941: the frame's whole cost, intervals the GPU made, the floor's frame); version 1, 2026-12-05
(#704, Gate 2 lane 2P); the TSR floor, Gate 3 lane P1. Read before changing `engine/page/res-governor.ts`, its wiring in
`features/pacing.ts` and `main.ts`, or a tier's `minRenderScale`/`maxRenderScale`/`qualityRenderScale` (`bay.ts`).
Every line cites what was opened. *(recall)* marks what was not re-read; use it as direction, never as a constant.

## What the sources say

**The signal is GPU time, not the frame interval.** Unreal "adjusts the primary screen percentage according to the
previous frames' GPU workload" [UE-DR]. Intel's sample uses "the GPU inner frame time excluding the present", because
with VSync on the frame time only reads as the refresh interval [Intel]. Unity HDRP averages `FrameTimingManager`
GPU frame time and skips readings of 0 as invalid [HDRP]. A vsynced interval says "late", never "how much room".

**Headroom.** UE `r.DynamicRes.TargetedGPUHeadRoomPercentage` = 10 (% of `FrameTimeBudget`) [UE-cvars]. HDRP aims at
the whole frame with no margin [HDRP].

**Reaction and hysteresis.** UE: a 16-frame history weighted 0.9 per frame back; at least 8 frames between changes
(`MinResolutionChangePeriod`, "to avoid input sample position interferences in TAA upsample"); after 2 consecutive
over-budget frames (`MaxConsecutiveOverBudgetGPUFrameCount`) a panic drop that resets the history; a minimum increase
threshold and amortised increases [UE-DR, UE-cvars]. HDRP: decisions on 15-frame averages; drop after 4 windows over
budget by half the range, rise after 8 windows under by a fifth; any window on the other side resets the counter, so
rises take twice as long as drops and are smaller [HDRP]. Intel: ignore readings where the frame time is much larger
than the GPU time [Intel].

**Range.** UE `MinScreenPercentage` 50, `MaxScreenPercentage` 100, per axis (50% is a quarter of the pixels); the max
sizes the preallocated targets [UE-DR, UE-cvars]. UE's TSR goes below 50% only for over-4K output or "exceptional
occasions" on consoles [UE-TSR]. Digital Foundry measured Spider-Man Remastered's PS5 Performance mode at near 4K
down to 1440p (about 67%), via a forum summary of DF's video, not DF's own page [DF-SM].

**Temporal upscaling.** FSR2 is created at `maxRenderSize` and takes each frame's `renderSize` without being
recreated; its jitter phase count is `ceil(8 n^2)` for upscale ratio n, so the sequence length follows the scale;
`reset` is for camera cuts only [FSR2]. UE's TAAU/TSR take per-frame screen-percentage changes; DR never changes the
secondary screen percentage [UE-DR].

**Other knobs.** HDRP ties volumetric clouds to half resolution and ray tracing and SSGI to thresholds below 50% of
the screen percentage [HDRP-global]. Spider-Man's RT 60 mode renders reflections at 720p "or lower when the image
resolution drops", with fewer dynamic shadows [DF-SM]. Intel's future-work list: particles, shadow map resolution,
motion-blur samples, pixel-size LOD [Intel]. No source gave a full ordered ladder.

**How players see it.** Nixxes (Spider-Man Remastered, Miles Morales, Ratchet & Clank): "Dynamic Resolution Scaling:
OFF, 30, 45, 60, or higher if your screen supports it"; choosing a target sets Upscale Quality to "Dynamic"; it works
with IGTI, DLSS and FSR, later XeSS [Nixxes]. Cyberpunk 2077 patch 1.2: minimum and maximum resolution percentages
around a target frame rate [CP-1.2].

## What ours does with it (`res-governor.ts`)

| Choice | Value | From |
|---|---|---|
| Signal (a GPU that draws passes in order: AMD, NVIDIA, Intel, not on an Apple platform) | the frame's whole cost: every pass stamped and added up (`gpu-frame-cost.ts`), read on two frames in three; the march's span is the part that grows with scale², the rest is taken as fixed and read again at each scale | UE, Intel, HDRP: GPU time. Measured: the frame clock alone read 13.4 ms of a 22 ms frame on an AMD APU (#941) |
| Signal (tile-based: Apple; Safari, phones) | late rAF intervals the GPU made: an interval the thread held (its own work and any long task over 85% of the frame) is left out, as is every frame while the world arrives | pass times overlap on a tile-based GPU (126 ms of spans in a 33 ms frame) and a phone's clock is not a measure (`raw-webgpu`); Intel: ignore readings where the frame time is much larger than the GPU time |
| Aim | 85% of the frame | UE's 10%, plus 5% for the copies between passes and the browser's own drawing |
| Smoothing | 0.2 weight a reading (readings come every ~3 frames, 2 frames late) | UE's 16-frame history |
| Outliers | a reading 1.5x the smoothed cost is held back until a second agrees | Intel |
| Panic | 2 over-budget readings in a row: believe them, drop at once | UE `MaxConsecutiveOverBudgetGPUFrameCount` = 2 |
| Change period | 8 frames | UE `MinResolutionChangePeriod` |
| Raises | after 30 frames wanting more than +0.04, half the way, at most +0.15; any reading that says the raise would not fit restarts the wait. On intervals: down a tenth every 20 frames, up 0.05 every 30 until a probe fails; a failed probe is undone at once and the next waits 240 frames, doubling up to eight times; a probe that holds a second makes the next ones quick again | UE amortised increases; HDRP's reset on reversal. Never slower to recover than to react (#941): with +0.05 a raise and 240 frames a step, a load that went took 20 s to give back |
| Where no picture holds the frame | at the floor with every step shed and still over the whole frame, the picture is fitted to the frame the floor gives (`paceMs`, whole refreshes) and given back to there. Whole cost: read off the model, let go when the model says the floor fits. Partial clock: the floor's measured intervals, 5% more late frames allowed than the floor had, and one 30-frame visit to the floor when the clock's cost drops a fifth. No clock: kept at the floor (nothing says when the cost changes) | owner's rule (#941): act only where acting buys the rate. An M1 Pro at Medium costs 12.8 ms + 30.8 ms x scale²: 20.5 at the floor of a 60 target |
| Range | desktop 0.5 to 1.0, and Performance with TSR down to 0.35 (`driveMinRenderScale`, #704); phone 0.5 to 0.75; XR 0.6 to 1.0; a page opens at the Quality scale and climbs | UE 50 to 100; below 50 only with a temporal upscaler whose output-size pass is cheap (UE's TSR goes there for over-4K output [UE-TSR]) |
| Quality mode | rests at 0.67 (TSR Quality); lowers only while the 30 lock is missed and the CPU is not the cause, then drops straight to the scale the model says fits (newest reading over the history); raises 0.05 per 240 calm frames, only when the model says it fits | owner's rule: a safety net; UE's panic drop. Measured: the east portal missed 27 to 34 of 40 frames at 0.65 while creeping 0.05 a step |
| Quality steps at the minimum | 1. froxel fog refreshed every other frame; 2. GI cascades re-traced over 16 frames, not 8; 3. sun shadow tiles get half their share (seven in all: `QUALITY_STEPS`). Restored in reverse when the step's measured saving fits with the scale 0.1 above the minimum, after 45 frames, as many as it is shed after | HDRP's volumetrics first; DF's Spider-Man fewer dynamic shadows; each step is a dispatch or uniform change, so none compiles a pipeline mid-race |
| The player's control | one Dynamic resolution switch; the Frame rate bank (30, 60, Max) is its target | Nixxes: DRS with a target frame rate |

Not done: a held lower frame rate where the floor cannot fit (the pacer's rate is never changed: a separate decision);
the return of the picture on a GPU with no clock at all; a split of the whole cost's fixed part into what shrinks with
the pixels and what does not (it settles from below instead); mip bias for the render ratio; quality steps
below 0.5 for the GI and ReSTIR resolution (they would compile pipeline variants).

## Sources

- [UE-DR] https://dev.epicgames.com/documentation/en-us/unreal-engine/dynamic-resolution-in-unreal-engine (opened 2026-12-05)
- [UE-TSR] https://dev.epicgames.com/documentation/en-us/unreal-engine/temporal-super-resolution-in-unreal-engine (opened 2026-12-05)
- [UE-cvars] UE 5.4 cvar pages, indxzero.github.io/ue544cvarwiki/articles/r.dynamicres.{frametimebudget,targetedgpuheadroompercentage,historysize,frameweightexponent,minresolutionchangeperiod,maxconsecutiveoverbudgetgpuframecount,changepercentagethreshold,increaseamortizationblendfactor}/ (a community copy of the source's help strings, not Epic's docs; opened 2026-12-05). The values of `ChangePercentageThreshold` (2%) and `IncreaseAmortizationBlendFactor` (0.9) are *(recall)*.
- [HDRP] https://raw.githubusercontent.com/Unity-Technologies/Graphics/master/Packages/com.unity.render-pipelines.high-definition/Runtime/RenderPipeline/HDDynamicResolution.cs (opened 2026-12-05)
- [HDRP-global] https://raw.githubusercontent.com/Unity-Technologies/Graphics/master/Packages/com.unity.render-pipelines.core/Runtime/Common/GlobalDynamicResolutionSettings.cs (opened 2026-12-05)
- [Intel] Binks, "Dynamic Resolution Rendering", 2011: https://www.gamedeveloper.com/business/sponsored-feature-dynamic-resolution-rendering (opened 2026-12-05)
- [FSR2] https://raw.githubusercontent.com/GPUOpen-Effects/FidelityFX-FSR2/master/README.md and src/ffx-fsr2-api/ffx_fsr2.h (opened 2026-12-05)
- [Nixxes] support.nixxes.com articles 48438642781459, 48534790169619, 48538446144403, 48674479197203 (read through Zendesk's JSON API; the HTML pages answer 403; opened 2026-12-05)
- [CP-1.2] https://wccftech.com/cyberpunk-2077-patch-1-2-ray-tracing-and-dlss-performance-test/ (opened 2026-12-05; CD Projekt RED's own notes were not reached)
- [DF-SM] https://resetera.com/threads/digital-foundry-spider-man-remastered-ps5-vs-ps4-pro-performance-ray-tracing-60fps-mode-tested.345367/reader/ (a summary of Digital Foundry's video; DF's pages were not reached)

Not reached: Digital Foundry and Eurogamer pages, NVIDIA's DLSS programming guide (PDF unreadable), any GDC talk on
DRS heuristics. Refresh when one is read, or when a run contradicts a constant above.
