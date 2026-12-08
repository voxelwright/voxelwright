# Dynamic resolution: how shipped engines govern it, and ours

Version 2, 2026-12-08 (#941: the clock's gain and the held rate); version 1, 2026-12-05 (#704, Gate 2 lane 2P); the TSR floor, Gate 3 lane P1. Read before changing `engine/page/res-governor.ts`, its wiring in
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
| Signal (clocked) | the frame clock's march span, per scale², plus the timed output-size passes (TAA, froxel fog, dynamic shadows, clouds) | UE, Intel, HDRP: GPU time |
| Signal (Safari, phones) | late rAF intervals, ignored while the main thread's own work is over 72% of the frame | no trustworthy clock (`raw-webgpu`) |
| Aim | 85% of the frame | UE's 10%, plus 5% for the passes our clock does not time |
| Smoothing | 0.2 weight a reading (readings come every ~3 frames, 2 frames late) | UE's 16-frame history |
| Outliers | a reading 1.5x the smoothed cost is held back until a second agrees | Intel |
| Panic | 2 over-budget readings in a row: believe them, drop at once | UE `MaxConsecutiveOverBudgetGPUFrameCount` = 2 |
| Change period | 8 frames | UE `MinResolutionChangePeriod` |
| Raises | after 30 frames wanting more than +0.04, half the way, at most +0.05; any reading that says the raise would not fit restarts the wait | UE amortised increases; HDRP's reset on reversal and slower rises |
| Range | desktop 0.5 to 1.0, and Performance with TSR down to 0.35 (`driveMinRenderScale`, #704); phone 0.5 to 0.75; XR 0.6 to 1.0; a page opens at the Quality scale and climbs | UE 50 to 100; below 50 only with a temporal upscaler whose output-size pass is cheap (UE's TSR goes there for over-4K output [UE-TSR]) |
| Quality mode | rests at 0.67 (TSR Quality); lowers only while the 30 lock is missed and the CPU is not the cause, then drops straight to the scale the model says fits (newest reading over the history); raises 0.05 per 240 calm frames, only when the model says it fits | owner's rule: a safety net; UE's panic drop. Measured: the east portal missed 27 to 34 of 40 frames at 0.65 while creeping 0.05 a step |
| Quality steps at the minimum | 1. froxel fog refreshed every other frame; 2. GI cascades re-traced over 16 frames, not 8; 3. sun shadow tiles get half their share. Restored in reverse when the step's measured saving fits with the scale 0.1 above the minimum, after 240 frames | HDRP's volumetrics first; DF's Spider-Man fewer dynamic shadows; each step is a dispatch or uniform change, so none compiles a pipeline mid-race |
| The player's control | one Dynamic resolution switch; the Frame rate bank (30, 60, Max) is its target | Nixxes: DRS with a target frame rate |

| Clock gain (#941) | a frame takes `clockGain` times what the clock says; learned after 20 frames in which the model says the frame fits and over 25% of intervals (or 10% of the slow share) are late and the main thread is not why; it only rises on late frames, and calm stretches ease it 5% per 240 frames to no less than 90% of what was learned | ours. Measured 2026-12-08 on an M1 Pro (Chrome, Metal) at Medium: the clock read 2.6 + 9.4 s² ms where the time between frames at a pinned scale was 17 + 25 s² ms, and the governor sat at 0.5 to 0.625 with nothing shed at a median 30 fps |
| What a frame takes, from intervals | drawing every refresh: the mean interval (a browser keeps a frame in flight behind the GPU, so 22 ms comes as 16.7 and 33.3); under a lock of two refreshes or more: the mean less half a refresh (a late frame restarts the pacer's schedule, so intervals are the cost rounded up); never less than the frame missed | Intel: vsynced intervals say "late", not "how much"; so they are used only where late |
| A late frame | over the frame by `lateFactor`'s quarter or by half a refresh, whichever is less (a fifth refresh in a lock of four is late); one the main thread held is in the slow share only | ours |
| Held rate (#941) | at the floor with every step shed (or CPU-bound, at twice the dwell) and still late for 2.5 s: lock to the fewest whole refreshes whose frame, times 0.92, covers what a frame takes, down to 15 a second; the model is set by that measurement; the budget is then the held frame | owner's rule: uneven frames are stutter where a steady lower rate is fine. In that M1 Pro chase 689 of 990 gaps were 33.3 ms, 243 were 25 and 28 were 16.7 |
| Back to a faster rate | 30 s on time with the cost at the floor inside 80% of the faster aim and the thread at half of it; a try that fails within a minute doubles the wait (to 32 times) | HDRP's slower rises, taken further: a rate that flaps is worse than either rate |

A held rate is not a target. `engine.graphics.resolution.target` stays the mode's rate and `resolution.held` says what
the governor holds: `play-gate.mjs` and the recorder judge against the target, so a hold of 15 a second reads as 15
against 60 and never as smooth (#940). Evenness at the held rate is the gate's `pace` line, apart from its verdict.

Not done: mip bias for the render ratio; quality steps below 0.5 for the GI and ReSTIR resolution (they would compile
pipeline variants); a hold in Quality mode (its locked 30 is not lowered); a way for the gain to come down past 90%
of what was learned without late frames (there is no signal of room under a lock: a vsynced interval says "on time",
not "by how much"); the true shape of the untimed cost (the M1 Pro's is 14 ms + 16 s² ms, neither a fixed sum nor a
ratio, so the gain learned at one scale is 10 to 25% off at another and is set again where the rate is held).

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
