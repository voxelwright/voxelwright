# Method: hypotheses, reduction, bisecting, recording

Every quote is from a page listed in [../sources.md](../sources.md).

## The chain from defect to failure

Zeller's terms: "A defect is an error in the program code. ... A fault is an error in the program state. Also
called infection. A failure is an externally visible error in the program behavior." The chain is "Mistake →
Defect → Fault → ... → Fault → Failure". Tracing back is hard because "program states are actually large", "you do
not always know whether a state is correct or not", and executions "can easily encompass thousands to millions of
steps".

For us the long middle of that chain usually crosses a boundary: wasm to JS (`told.ts` decoding), worker to page
(`mover.ts` replies), CPU to GPU (buffers, uniforms), world process to client (frames). Put the first check at the
boundary nearest the failure, and move it back one boundary at a time. Zeller's slicing advice is the same move:
"follow back its dependencies: Data dependencies indicate where the value came from. Control dependencies show why
a statement was executed."

## Scientific debugging, written down

Zeller's loop: "Formulate a question"; "Invent a hypothesis"; formulate a prediction that "would distinguish the
hypothesis from likely alternatives"; "Test the prediction ... in an experiment"; "Repeat Steps 2–4 until there
are no discrepancies". On an issue, that is four lines per round:

```
Hypothesis: the smoke grid is recentred twice per frame by two callers.
Prediction: logging recenter() callers shows feedGrid and draw alternating every frame after the blast.
Experiment: game_eval hook on recenter, 60 frames after game_world blast at the reported cell.
Result: confirmed / refuted, with the numbers.
```

An agent's commonest failure is to skip "Prediction" and go from hypothesis straight to a fix. A prediction that
cannot come out wrong is not a test. Julia Evans: "in debugging, even failed experiments are progress".

## Reducing an input

Delta debugging "first removes larger chunks of size 1/2; if this does not fail, then we proceed to chunks of size
1/4, then 1/8 and so on." Best case `O(log₂ n)` tests, worst `O(n²)`; the result is "1-minimal, meaning that every
character contained is required". Regehr: the plain version "often gets stuck at a local maximum" on structured
inputs; replacing a chunk with something simpler (a constant for a variable) gets further, and running different
reducers one after another escapes local minima.

The part that decides success is the **interestingness test**: the script that says "this still shows *our*
failure". Regehr's warnings:

- A lax test lets "the reduction of one bug to get hijacked by a different bug". Match the exact signature (the
  anomaly kind and place, the error text, the measured value past its limit), not "something went wrong".
- Order its conditions so cheap and likely-to-fail ones come first, for early bail-out.
- Guard against hangs: his tests use `ulimit -t 1` because "infinite loops sometimes get into the program".
- C-Reduce runs each test "in a fresh temporary directory containing a copy of the file". Our equivalent: a
  fresh browser profile per run (`kit.mjs` throwaway profiles), never a profile that remembers the last run.

What we reduce: a recorder trace (drop keyframes, edits, cars until the anomaly stops reproducing), a scenario
(fewer bodies, a smaller blast, a shorter drive), a place (move `?at` toward the origin to test an `f32` theory),
and the set of subsystems (`engine.off`). We have no automatic reducer for traces; replay is not deterministic, so
run each candidate several times and count, rather than trusting one run.

## Bisecting history

`git bisect run <cmd>`: "exit with code 0 if the current source code is good/old, and exit with a code between 1
and 127 (inclusive), except 125, if the current source code is bad/new. Any other exit code will abort". A program
that ends with `exit(-1)` leaves 255 and aborts the bisect. "The special exit code 125 should be used when the
current source code cannot be tested", for a commit that does not build. Skipping a commit next to the culprit
leaves Git "unable to tell exactly which of those commits was the first bad one".

- `--first-parent` follows only merge commits on main: "particularly useful in avoiding false positives when a
  merged branch contained broken or non-buildable commits". Most of main's recent history is squash-merged PRs (one commit each), but older
  merges of long-lived branches exist; use it when a bisect lands inside one.
- `--term-old`/`--term-new` (or `old`/`new`) find when something *changed*, e.g. when a frame time first went
  past a number.
- The test command must be the reproduction, scripted, with a timeout, exiting 125 when the build fails. For a
  page fault that means building `core.wasm` per step; on a shared machine, bisect the TypeScript side first
  (most of our regressions, like #215, were there) and keep the wasm fixed if the fault allows it.

Zeller generalises bisecting to sets of changes: delta debugging on a diff finds the minimal failing subset, at
the cost that "Every test requires a rebuild and rerun" and applied subsets can be inconsistent.

## Statistical localisation

When many traces show a failure and many do not, correlate. Zeller's Ochiai ranking scores an event by how often
it appears in failing against passing runs, and "any data item a collector can extract from the execution can be
used for correlation analysis". Our cheap version: `scan.mjs` clusters by signature; compare the keyframe fields
(`perf`, `mode`, car speed, graphics setting, device) of traces in a cluster against traces without it. A field
that separates them is a lead, never a cause.

## Record and replay

rr makes a recorded Linux process replay "exactly the same in every run", down to memory addresses, so you can
watch a location and run backwards to the write that set it (`watch -l`, then `reverse-cont`). Its cost is
modest for CPU-bound work ("around a 1.2x to 1.4x slowdown") but threads run on one core. Its chaos mode
randomises priorities and starves low-priority threads for short spans (at most 20% of run time) to surface races.

We have no such thing for the page: WebGPU, workers and wall-clock timing are not captured. What we have, and
what it is good for:

- The recorder trace: context (where, what mode, what perf, what happened just before). A lead.
- `replay.mjs`: puts you at the place and roughly through the last seconds. A lead, sometimes a reproduction.
- Seeds (`?scenario=&seed=`, `street.rng`, `chaos-soak --seed`): repeatable plans, not repeatable physics.
- Rewind: a play mechanic; looks again at the last seconds of loose pieces.

Riot's experience is the warning: making a server deterministic for replay "required almost a full year of effort
from multiple engineers", and the largest single part was unifying clocks so time is "sampled once at the start of
each frame". If we ever want true replay, that is where to start: one clock, seeded randomness everywhere, inputs
recorded per step.

## Fresh eyes and the audit trail

Agans: "When it took us a long time to find a bug, it was because we had neglected some essential, fundamental
rule". His sixth rule, "KEEP AN AUDIT TRAIL", and eighth, "GET A FRESH VIEW", are what our issue comments and
independent reviewers are for. Dawson's lesson from game servers: "most bugs are not that esoteric. Sometimes
tracking down a bug is as simple as paying attention to server dashboards, spending a few minutes in a profiler,
or looking at compiler warnings."
