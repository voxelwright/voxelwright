# Gameplay Lab

Find the first difference between two saved attempts without starting a browser or loading the city. Use the checked-in anonymized fixtures or local test captures. Keep paths, identifiers and output local. Route raw private reports through `engine/replay.ts` only.

## Check the timing control

Run from the repository root. Omit `--text` for JSON with source indices, build information, missing observations, and the rerun command.

```sh
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --text
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --strike 14 --before-ms 500 --after-ms 500
```

The 15th strike at 40,801 ms has two sources, edit 14 and event 75. Their timestamps can differ by up to 5 ms. The lab pairs equal geometry one to one, reserving exact matches first. The two neighbouring samples at 40,726 and 40,993 ms show a stationary player. Those 267 ms are unobserved. A frame stamped at the same millisecond as a recorded strike stays in the window because its order relative to the strike is unknown.

## Compare a moving approach

With the traversal course and a built core, capture a repeat and a changed shot. Write to a private temporary directory. For a comparison across builds, repeat the same capture command on each revision with its corresponding core. Check the build, dirty flag, core hash, seed, rate and wall material in the JSON before judging the result.

```sh
runs=$(mktemp -d)
node kits/test/motion/breach.ts glass 60 > "$runs/a.json"
node kits/test/motion/breach.ts glass 60 > "$runs/b.json"
node kits/test/motion/breach.ts offset 60 > "$runs/offset.json"
node scripts/gameplay-lab.ts "$runs/a.json" "$runs/b.json" --text
node scripts/gameplay-lab.ts "$runs/a.json" "$runs/offset.json" --text
node scripts/gameplay-lab.ts "$runs/a.json" --t-ms 2033 --before-ms 50 --after-ms 50
```

The course applies a direct voxel blast after the controller sample at 1,000 ms. At 60 Hz the next sample is at 1,017 ms. The runner moves toward decreasing Z. The lab reports the first sampled foot position beyond the far plane and the final speed in metres per second. The runner can still be partly inside the opening. `contactTimeMs` stays null. This course cannot tell us when the wall first became passable, whether a live rocket would hit it, or how the action looked.

## Read a comparison

- Read `verdict` first. `incompatible_clocks` rules out alignment. The lab keeps recorded elapsed milliseconds separate from simulation time and the bounded sleep delays in replay. `incomplete_data` flags missing evidence such as a truncated bracket. Check `missingFields` on both sides.
- For `diverged`, inspect `firstDivergence` and then `firstChangedEdit`, `inputComparison` and `strikeComparison`. A different starting surface or seed is a different experiment. A changed input or strike can precede a changed pose. Identical controls alone cannot explain the result.
- `identical` means the compared observations agree. The lab checks the full ordered streams of sampled controls, poses (including vehicle rotation), timestamps and every recorded world edit. Event-only edits have incomplete evidence. Build and core differences are shown separately so that a comparison across revisions can still match. It does not resimulate a recording or certify identical world state. Capture matching starts and sampling rates. No time shift or interpolation is applied.
- Use `evidenceLinks` to find the original frame, event and edit indices. Inspect one file around the mismatch with `--t-ms` or a zero-based `--strike` (default last). The evidence window defaults to 1,500 ms each way and 64 non-edit events. Adjust it with `--before-ms`, `--after-ms` and `--max-events`. Changing the focus leaves crossing measurements anchored to the course blast.
- Use `--baseline-clock` and `--candidate-clock` to declare the expected sources, or `--clock` for both. A conflicting declaration rejects the comparison.

Run `node --test scripts/gameplay-lab.test.ts` for the offline cases. They also run under the root fast checks.

## Explain single-hit impact timing

`scripts/gameplay-impact.ts` (`explainImpact`) joins real offline captures for one hit without inventing missing times or aligning by ordinal. It reuses `buildImpactRows` (`engine/perf/damage-latency.mjs`), `normalizeAudioTrack` (`engine/perf/audio-track.mjs`), and `inspectTrace` / `dedupRecordedEdits` (`scripts/gameplay-lab.ts`), and optionally reads `engine/perf/timeline.ts` trace JSON.

- **Separate clocks and required bridges:** `damage-latency` records `page_performance_ms` (`performance.now()`, worker turns shifted by `performance.timeOrigin` with 0.201 ms cross-thread slack). `audio-track` records `audio_context_rel_ms` relative to `AudioContext.currentTime` at `__audioTrack.begin()`. `recorder.ts` records `recorder_t_ms` relative to `startedMs` (and `breach-approach` uses `simulation-ms`). `timeline.ts` subtracts `metadata.originUs` at export. Cross-clock joins require an explicit `clockBridge` (`audioOriginPerfMs` and/or `recorderOriginPerfMs`); without one, `explainImpact` refuses the join (`refused_unaligned_clock`) and returns a safe partial result.
- **Hit identity:** `damage-latency` rows carry `intent` and `impactMs`, `recorder` strikes carry `t` and 10 cm cell `at`, and `audio-track` cues carry per-kind ordinal `id`, `kind`, `scheduledMs`, `travelMs`, and 10 cm cell `pos` (`[0, 0, 0]` for head cues). Because `damage-latency` omits `at` and `audio-track` omits `intent`, `explainImpact` never joins solely by ordinal: it requires aligned timestamps within a bounded window, spatial agreement when coordinates are available, and a unique match (`refused_unrelated_impact` or `refused_ambiguous` otherwise).
- **Honest stage boundaries:** `contact.contactMs`, `visual.visibility.visibleOpeningMs`, `visual.visibility.scanoutMs`, and `audio.heard.heardMs` stay `null`. Draw submission (`predictedSubmitMs`, `confirmedSubmitMs`) is reported separately from the post-submit rAF presentation estimate (`predictedPresentedMs`, `confirmedPresentedMs`, `presentationSource: 'post-submit-rAF'`). Audio emission scheduling (`scheduledMs`) is reported separately from acoustic propagation (`travelMs`) and node start (`scheduledMs + travelMs`), so distant travel delay is not confused with a late-scheduled cue.
- **Smallest missing producer observations:** to join raw Perf Lab and recorder captures automatically without an external bridge, future capture slices would need `clockBridge.audioOriginPerfMs` (page `performance.now()` sampled at `__audioTrack.begin()`), `clockBridge.recorderOriginPerfMs` (`startedMs` or `performance.now()` anchor in recorder JSON), `damage.impacts[].at` (10 cm cell) or `audio.events[].intent`, real `contact_events`, display scanout/visibility readback, and `audio.outputLatencyMs`.

Run `node --test scripts/gameplay-impact.test.ts scripts/gameplay-lab.test.ts` to verify the offline impact-timing and Gameplay Lab suites.
