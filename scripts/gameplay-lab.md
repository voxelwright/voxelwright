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
node kits/test/motion/breach.ts brick 60 > "$runs/brick.json"
node scripts/gameplay-lab.ts "$runs/brick.json" --text
node scripts/gameplay-lab.ts "$runs/a.json" "$runs/b.json" --text
node scripts/gameplay-lab.ts "$runs/a.json" "$runs/offset.json" --text
node scripts/gameplay-lab.ts "$runs/a.json" --t-ms 2033 --before-ms 50 --after-ms 50
```

The course applies a direct voxel blast after the controller sample at 1,000 ms. At 60 Hz the next sample is at 1,017 ms. The runner moves toward decreasing Z. Glass and offset captures last 2.5 seconds. Brick captures last four seconds. The runner can still be partly inside the opening at the first sampled foot position beyond the far plane. `contactTimeMs` stays null. This course cannot tell us when the wall first became passable, whether a live rocket would hit it, or how the action looked.

Inspect `approach.solver` in the JSON. Match the first opposing body to the IDs at the largest drop in speed. A negative fragment speed means it travelled toward the start in the interval before contact. A previous world hit can be a bounce. Check `crossing.speedMps` beside `crossing.displayMps` to see how much the display smoothed the slowdown. Two new captures compare all recorded solver steps. Comparing with a capture that lacks this history reports incomplete data.

## Read a comparison

- Read `verdict` first. `incompatible_clocks` rules out alignment. The lab keeps recorded elapsed milliseconds separate from simulation time and the bounded sleep delays in replay. `incomplete_data` flags missing evidence such as a truncated bracket. Check `missingFields` on both sides.
- For `diverged`, inspect `firstDivergence` and then `firstChangedEdit`, `inputComparison` and `strikeComparison`. A different starting surface or seed is a different experiment. A changed input or strike can precede a changed pose. Identical controls alone cannot explain the result.
- `identical` means the compared observations agree. The lab checks the full ordered streams of sampled controls, poses (including vehicle rotation), timestamps and every recorded world edit. Event-only edits have incomplete evidence. Build and core differences are shown separately so that a comparison across revisions can still match. It does not resimulate a recording or certify identical world state. Capture matching starts and sampling rates. No time shift or interpolation is applied.
- Use `evidenceLinks` to find the original frame, event and edit indices. Inspect one file around the mismatch with `--t-ms` or a zero-based `--strike` (default last). The evidence window defaults to 1,500 ms each way and 64 non-edit events. Adjust it with `--before-ms`, `--after-ms` and `--max-events`. Changing the focus leaves crossing measurements anchored to the course blast.
- Use `--baseline-clock` and `--candidate-clock` to declare the expected sources, or `--clock` for both. A conflicting declaration rejects the comparison.

Run `node --test scripts/gameplay-lab.test.ts` for the offline cases. They also run under the root fast checks.

## Explain one impact

Start with the checked-in recorder fixture. It identifies the strike at 40,801 ms and a 267 ms gap between samples. It cannot time the first visible opening. Omit `--text` for source indices, stage offsets, missing measurements and frame equivalents at the supplied refresh rate.

```sh
node scripts/gameplay-impact.ts --recorder engine/test/fixtures/sessions/sf-blasts-foot.json --strike 14 --text
```

For a saved Perf Lab damage run use the raw `--out` file. Select a row by intent or by zero-based `--impact-index` when the run has multiple hits. A timeline made from that run can place the marker within a frame. It repeats the damage evidence, so it cannot independently confirm a hit.

```sh
node engine/perf/timeline.ts --damage raw.json --out timeline.json
node scripts/gameplay-impact.ts --damage raw.json --impact-index 0 --timeline timeline.json --hz 60 --text
```

### Comparing sources from one page

The usual damage and audio commands each open their own page. Keep those runs separate. For a test that captured multiple sources together, supply the measured impact position with `--at x,y,z` in 10 cm cells. Add the matching files with `--recorder session.json`, `--audio track.json` and `--bridge clocks.json`. Record the following numbers during capture.

| Bridge field | What to record |
| --- | --- |
| `recorderOriginPerfMs` | The recorder's `startedMs` on the page performance clock |
| `audioOriginPerfMs` | Page `performance.now()` at the audio track's `begin()`, when the audio clock is sampled |
| `timeOrigins` | An object with the page's `performance.timeOrigin` for each supplied source under `damage`, `recorder` and `audio` |

Omit unavailable fields. Different page origins or unaligned clocks prevent a match. Without recorded origins a numeric bridge is labelled `caller_asserted`. Cross-source findings in that case are provisional. The offline breach course uses simulation time and stays separate from the page clock.

- The recorder window is ±50 ms. Audio emission must fall from 25 ms before to 250 ms after the request. Positions must agree within one cell. A time-only candidate cannot supply a missing location or confirm a delay. An overlapping impact makes the association ambiguous.
- By default the tool looks for the blast's crack and boom. At the same position within 3 ms they form one pair. JSON lists both under `audio.members`. Use `--audio-kind struck/skin/46` or `--audio-event-id struck/skin/46:1` to inspect an individual cue. IDs are local to each track. A head cue has no world position.
- The diagnostic flags emission scheduled over 25 ms late and a confirmed presentation estimate over 100 ms late. These are inspection thresholds. Propagation time is listed separately. An early recorder entry can indicate a clock or identity problem. The recorder logs a request.
- Check `joins` and `missingObservations` before judging `firstMismatch`. A confirmed submission and the next animation frame estimate separate stages. Physical contact, visible change, display scanout and heard sound remain unknown. A clean timing result says nothing about whether a player saw or heard the impact.

Run `node --test scripts/gameplay-impact.test.ts scripts/gameplay-lab.test.ts` for the offline tests. The root fast checks include both suites.
