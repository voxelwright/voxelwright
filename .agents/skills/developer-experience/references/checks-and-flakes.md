# Checks and flakes

Depth for rules 2 to 4 of [SKILL.md](../SKILL.md). Sources in [sources.md](../sources.md).

## What Google measured

| Measure | Value | Source |
|---|---|---|
| Test runs reporting a flaky result | about 1.5% | Micco 2016 |
| Tests with some flakiness | almost 16% ("more than 1 in 7") | Micco 2016 |
| Pass-to-fail transitions in post-submit involving a flaky test | about 84% | Micco 2016 |
| Tests with a flaky run in a week | about 63,000 of 4.2 million ("less than 2%") | Listfield 2017 |
| Flaky in a week, by size | small 0.5%, medium 1.6%, large 14% | Listfield 2017 |
| Correlation of flakiness with binary size / RAM | r² 0.82 / 0.76 | Listfield 2017 |
| Where tests "begin to lose value" | approaching 1% flakiness | *SWE at Google*, ch. 11 |
| Google's own flaky rate | around 0.15%, "thousands of flakes every day" | *SWE at Google*, ch. 11 |

What follows from it:

- **Size predicts flakiness more than the tool.** Listfield: "binary size accounts for larger deviations in
  flakiness than the tool you use", and it is "a continuous function rather than a step function". Java and Python
  WebDriver tests (10.45% and 18.72% flaky) track binary size and RAM like the rest. Our page checks are the largest kind: a real Chrome, a real
  GPU, a server, often a world. Expect them to flake more than `cargo test`, and keep the logic they guard
  testable in small checks too.
- **Rerun policies hide breakage.** In Micco's example, Google's "fails 3 times in a row" marking means a broken 15-minute test takes "3
  executions of the test ... or 45 minutes" to show, and "encourages developers to ignore flakiness".
- **Quarantine needs a bug.** Their tool "files a bug for developers to reduce the flakiness", and the post warns it
  "could easily mask a real race condition".
- **Trust is the asset.** "Tests derive their value from the trust engineers place in them ... A bad test suite can
  be worse than no test suite at all" (*SWE at Google*).

## How our runners record it

- `scripts/checks.mjs` holds, per check, `serial` ("runs alone ... it fails under load"), `local` (never in CI, with
  the reason), `skip` (cannot run, with the reason) and `seconds`. The reasons carry the measurement, for example
  `host-regressions`: "failed 2 of 3 on main and on #85-87 at load 25-46". That is the flake register for the root
  runner; keep each entry measured and dated.
- The engine runner has no such register in code. Its known flakes under GPU contention (`shared`, `falls`,
  `living`, `water`) live in #304's handoff comment. The GPU lease in `engine/test/kit.mjs` is the mitigation:
  page checks that draw take turns, and a stale holder is reclaimed and logged.
- `lead-orchestration`: "Rerun a red page check once, and keep its output, before calling it a regression." One
  rerun with the output kept is evidence; a loop is not.

## Order of moves for a check that flakes

1. Keep the failing output (`.check/<name>.log`, or the engine runner's output).
2. Rerun once alone. Pass alone and fail together means load: mark it `serial`, or take a GPU turn.
3. Fails alone too: it is a defect in the check or the code. File it with both outputs.
4. Only then `skip` or `local`, with the measurement and the issue in the reason.
5. Look for the race the flake points at. Timing tests that depend on wall-clock bounds (`villager-gen`'s 50 ms,
   missed at 53 ms on a hosted runner) should measure in steps or a fake clock where they can.
