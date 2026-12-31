# Gameplay Lab (Offline CLI)

Offline inspection and comparison CLI for recorded Reporting v3 session traces (`SessionTrace` / `FeedbackPayload` from `engine/page/recorder.ts`), built for the first offline slice of `#2961`.

It reads saved local JSON traces directly without booting a browser or the city, uses recorded `t` timestamps in milliseconds (`engine/replay.ts` clamps playback delays to `40..350 ms`), deduplicates `edits[]` against mirrored `edit:*` events by 1-to-1 identity while retaining both source indices, and never infers exact contact time from sparse 5 Hz keyframes.

## Usage

Run commands from the repository root:

```sh
# Inspect a single recorded trace around its last deduplicated strike (JSON output)
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json

# Concise plain-text summary
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --text

# Inspect a specific 0-based strike or explicit recorded timestamp with custom window bounds
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --strike 14 --before-ms 1000 --after-ms 1000
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --t-ms 40801 --max-events 32

# Compare two recorded traces (baseline then candidate)
node scripts/gameplay-lab.ts <baseline.json> <candidate.json>

# Flag mismatched clock sources explicitly (refuses fake alignment)
node scripts/gameplay-lab.ts <baseline.json> <candidate.json> --baseline-clock recorder_t_ms --candidate-clock replay_wall_ms
```

## Options

- `--strike <n|last>`: 0-based deduplicated strike index or `last` (default: `last`).
- `--t-ms <ms>`: anchor the bounded window at an explicit recorded timestamp in ms instead of a strike.
- `--before-ms <ms>`: bounded evidence window before the anchor in recorded ms (default: `1500`).
- `--after-ms <ms>`: bounded evidence window after the anchor in recorded ms (default: `1500`).
- `--max-events <n>`: maximum non-edit events included in the bounded window (default: `64`).
- `--clock <source>`: declared clock source label for single-trace inspection (default: `recorder_t_ms`).
- `--baseline-clock <source>`: declared clock source label for the baseline trace in compare mode.
- `--candidate-clock <source>`: declared clock source label for the candidate trace in compare mode.
- `--text`: print a concise plain-text summary instead of JSON.
- `--help`: print usage text.

## Guarantees & Limits (First Offline Slice)

- **Recorded-only provenance**: sets `observationMode: "recorded_only"` and lists missing fields (`seed`, `meta.release`, `meta.coreBuild`, `per_tick_inputs`, `contact_events`, truncation gaps) explicitly.
- **Identity deduplication**: pairs each `edits[]` record 1-to-1 with its mirrored `events[]` `edit:<op>` entry by `(op, at, radius)`, preserving simultaneous strikes as distinct entries, handling small clock-tick mirror offsets (`<= 5 ms`) with `sourceOffsetMs`, and retaining both `editIndex` and `eventIndex`.
- **No hidden offsets or fake clock alignment**: reports exact `anchorOffsetMs`, per-strike `offsetMs`, and `timeOffsetMs` at the first changed input; refuses alignment when clock sources or timestamp domains disagree (`verdict: "incompatible_clocks"`).
- **No inferred contact times**: `contactTimeMs` is always `null` for sparse keyframe traces. For `engine/test/fixtures/sessions/sf-blasts-foot.json`, the adjacent keyframes (`[137]` at `40,726 ms` and `[138]` at `40,993 ms`) leave `267 ms` unobserved and report a stationary player (`caseRole: "timing_control_stationary"`).
- **Sanitized output**: omits raw feedback text, URLs/query strings, environment bags, screenshots, anomaly message text, and arbitrary event strings, and POSIX-quotes `rerun.command` safely.

## Tests

```sh
node scripts/gameplay-lab.test.ts
```
