# Dynamic resolution: how shipped engines govern it, and ours

Version 4, 2026-12-08 (#941, even frames: the governor asks the pacer for the frame its floor gives, takes that lock
at one frame in ten late and lets it go at one in forty); version 3, 2026-12-08 (#941, after its review: the floor asked again on a timer, the cost's split fitted, late frames
the thread had a hand in, slow steps without a clock); version 2, 2026-12-08 (#941: the frame's whole cost, intervals
the GPU made, the floor's frame); version 1, 2026-12-05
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
| Signal (a GPU that draws passes in order: AMD, NVIDIA, Intel, not on an Apple platform) | the frame's whole cost: every pass stamped and added up (`gpu-frame-cost.ts`), read on two frames in three whatever the readback's speed (the frame clock takes one frame in three at most). The march's span grows with scale²; how much of the rest does too is fitted (`grow`) from the two readings before each change of scale and the three after it (a panic drop left out: the scene has just changed; and changes of under 0.05 in scale squared), held between the march alone and the whole frame, 0.3 of the way a pair. If no reading comes for 90 frames the model is let go and intervals steer until one does | UE, Intel, HDRP: GPU time. Measured: the frame clock alone read 13.4 ms of a 22 ms frame on an AMD APU (#941). The fit is from readings a few frames apart because over a longer history the scale and the scene's cost move together (the scale is lowered because the scene got dearer), which biases a regression. Simulated with the march a fifth of what shrinks: 73 changes of scale in 50 s taking the rest as fixed, 14 fitted |
| Signal (tile-based: Apple; Safari, phones) | late rAF intervals the GPU made: an interval the thread held (its own work and any long task over 85% of the frame) is left out, one it had a hand in (its own work over half the frame, `workMs`; not how late the frame began, which is long under a GPU that is behind too: read as the thread's hand it took an M1 Pro's floor for the thread's doing) counts for half, and every frame while the world arrives is left out. Dwells are counted in frames of the mode's rate (a two-frame interval counts two) | pass times overlap on a tile-based GPU (126 ms of spans in a 33 ms frame) and a phone's clock is not a measure (`raw-webgpu`); Intel: ignore readings where the frame time is much larger than the GPU time. Half, not none: a GPU truly over makes every frame late and must still bring the picture down under a busy thread; one late frame in four with 11 ms of thread work must not (it took the picture to the floor and held 30, #941's review) |
| Aim | 85% of the frame | UE's 10%, plus 5% for the copies between passes and the browser's own drawing |
| Smoothing | 0.2 weight a reading (readings come every ~3 frames, 2 frames late) | UE's 16-frame history |
| Outliers | a reading 1.5x the smoothed cost is held back until a second agrees | Intel |
| Panic | 2 over-budget readings in a row: believe them, drop at once | UE `MaxConsecutiveOverBudgetGPUFrameCount` = 2 |
| Change period | 8 frames | UE `MinResolutionChangePeriod` |
| Drops | whole cost: when the smoothed cost is over the aim by 5% (`dropBand`), to the scale the model says fits | a drop for any excess over the aim, with no band, moved the scale on readings' noise alone: 20 to 26 changes in 50 s even with the split known (#941's review) |
| Raises | after 30 frames wanting more than +0.04, half the way, at most +0.15; any reading that says the raise would not fit restarts the wait. On intervals: down a tenth every 20 frames, up 0.05 every 30 until a probe fails; a probe is on trial for ten seconds against 10% of late frames (`probeShare`: it was made with the frames on time), a failed one is undone at once and the next waits 240 frames, doubling up to eight times; a probe that holds a second makes the next ones quick again. Two drops running are a load that grew (the way back is quick again); one alone is the level's own wander and keeps the wait | UE amortised increases; HDRP's reset on reversal. Never slower to recover than to react (#941): with +0.05 a raise and 240 frames a step, a load that went took 20 s to give back. Taking any drop for a load that grew sent the next probe at once: on the play gate's phone profile (an M1 Pro, no clock, the GPU near the frame at the floor) the picture pumped and drew 5 to 10% fewer frames than main |
| Where no picture holds the frame | the picture is given back, fitted to the frame the floor gives (`paceMs`: the next whole number of refreshes, or the floor's usual one, never longer than Quality's lock on the display), and the pacer is asked to draw at that frame (`lockMs`; `features/pacing.ts` holds the one pacer to it with `FramePacer.hold`): 30 under 60 on 60 Hz, 41.25 then 33 under 55 on 165 Hz, 40 then 30 on 120 Hz, 48 then 36 on 144 Hz. Whole cost: at the floor with every step shed and the model still over the whole frame for 45 frames. Partial clock: the rate is not held where over one frame in ten is late by the GPU alone on a slow average (weight 1/60 a frame; thread-joint late frames not counted) or over a quarter on the quick one; the scale comes down, and at the floor one visit asks the floor (every step shed at once, frames drawn as they come, late frames counted against the mode's own frame). A first visit takes the lock at the 12th late frame of 120; if the thread had a hand in most of the floor's late frames no lock is taken and the frame stays the mode's (only the late frames the floor had are allowed). Given back, the floor is asked again after 10 s, then 20, 40, 80 and every 160 s, and (no sooner than 10 s after the last) when the cost it sees drops a fifth. A partial clock's visit lets the lock go while it lasts and lets go for good only with under 6 late frames in 240 (ending at the 6th); a whole cost's keeps the lock and is judged by the passes read at the floor. A visit that finds the frame on intervals keeps every step shed and gives them back one every 150 frames. A lock taken again sooner after a release than the next hold starts from that hold. A visit the world's arrival cuts short is called off at once (the floor is no place to wait) and made again 10 s on, a first visit 2.5 s on. A new floor or ceiling (`setRange`) asks afresh. No clock: kept at the floor, no lock | owner's rule (#941): act only where acting buys the rate; and his ruling of December 5, 2026 that a rate is a whole fraction of the refresh. Fitted to 30 with frames shown as they were ready, an M1 Pro drew one- and two-refresh frames by turns (292 and 726 in a 30 s chase, and 687 and 547 in one the old verdict called smooth). One in ten is the play gate's bound for even frames. The bars: a floor 5% late fails a first visit 1 time in 100 and passes a later one 1 in 50; one at 10% passes a later one 3 times in 100,000 (binomial). With 2 s and one in twenty for the later visit the M1 Pro's lock was let go on a light stretch of the chase and taken again 6 s on. The timer because the clock does not see every cost: a burst in passes it does not time held 30 for the rest of the session, with 60 at scale 0.65 there to be had (#941's review). A machine that never fits is at its floor for a third of a second at 10, 30, 70, 150 s and every 160 s after. Simulated (`res-governor.mjs`): every frame late, locked in 2.3 s; one in three, 1.6 s from scale 0.55; one in six, 5.3 s (5.5 s from 0.8: the way down is a tenth at a time, since a picture between may hold the rate); one in thirty, never |
| Range | desktop 0.5 to 1.0, and Performance with TSR down to 0.35 (`driveMinRenderScale`, #704); phone 0.5 to 0.75; XR 0.6 to 1.0; a page opens at the Quality scale and climbs | UE 50 to 100; below 50 only with a temporal upscaler whose output-size pass is cheap (UE's TSR goes there for over-4K output [UE-TSR]) |
| Quality mode | rests at 0.67 (TSR Quality); lowers only while the 30 lock is missed and the CPU is not the cause, then drops straight to the scale the model says fits (newest reading over the history); raises 0.05 per 240 calm frames, only when the model says it fits | owner's rule: a safety net; UE's panic drop. Measured: the east portal missed 27 to 34 of 40 frames at 0.65 while creeping 0.05 a step |
| Quality steps at the minimum | 1. froxel fog refreshed every other frame; 2. GI cascades re-traced over 16 frames, not 8; 3. sun shadow tiles get half their share (seven in all: `QUALITY_STEPS`). Whole cost: restored in reverse when the step's measured saving fits with the scale 0.1 above the minimum, after 45 frames, as many as it is shed after. On intervals nothing says what a step saves: one step every 150 frames (2.5 s), shed or given back (on the M1 Pro's phone profile each step read within 0.4 ms of nothing, `--ablate`, 2026-12-08) | HDRP's volumetrics first; DF's Spider-Man fewer dynamic shadows; each step is a dispatch or uniform change, so none compiles a pipeline mid-race |
| The player's control | one Dynamic resolution switch; the Frame rate bank (30, 60, Max) is its target | Nixxes: DRS with a target frame rate |

Not done: a lock on a GPU with no clock at all (a phone keeps its floor); a visit that tells what the floor will
give for the next ten seconds, not the last four (a chase's light stretch can let a lock go that the next block takes
again: the holds double for that); a measure of the whole frame on a tile-based GPU, which would let a visit read the
floor without letting the lock go; a whole cost's lock decided before every step is shed (their savings are not known
until each is); the return of the picture on a GPU with no clock at all; a visit that sheds less than every step (it changes the
lighting for half a second each time); a per-pass split of the whole cost (the fit is one number for the frame); mip
bias for the render ratio; quality steps below 0.5 for the GI and ReSTIR resolution (they would compile pipeline variants).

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
