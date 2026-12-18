---
name: debugging
description: How to find and remove a fault in Voxelwright's engine, and how to review code for whether its faults can be found. Covers reproducing and shrinking, bisecting history, inputs and subsystems, observing with the flight recorder, traces and replay, one hypothesis at a time, timing faults and heisenbugs, WebGPU errors and device loss, wasm panics and memory views, phone-only faults, multiplayer desync, root cause against symptom, turning every fault into a check that fails on the old output, and the ways agents debug badly. Load before chasing any bug, anomaly cluster or owner report in engine/, before writing a regression check, or before reviewing error handling, recovery paths, the recorder, replay, the studio tools or test harnesses.
---

# Debugging

Version 1, 2026-12-01 (#360, part of #304). A discipline skill: method and judgment, tied to the tools this repo
has. Driving the game is `game-studio`; float determinism and NaN guards are `simulation-numerics`; device and
timing traps are `raw-webgpu`; iPhone memory is `webkit-footprint`; memory views and hot loops are `performance`
and `rust-wasm-core`; check runners and flaky checks are `developer-experience`; briefing agents and verifying
their work are `agentic-development`. This skill points to them rather than repeating them.

Every quote and number below comes from a page that was opened, listed in [sources.md](sources.md). Depth lives
in `references/`; read only the file the task needs:

- [references/tools.md](references/tools.md): what our recorder, scanner, replay, rewind, studio tools, switches,
  error paths and checks do today, what is missing, and greps to re-check each absence.
- [references/cases.md](references/cases.md): nine faults from this repo, told from their issues and PRs.
- [references/method.md](references/method.md): scientific debugging, input reduction, `git bisect run`, record
  and replay, statistical localisation.
- [references/faults.md](references/faults.md): recipes by fault class: GPU, wasm, phone, desync, timing.

## Not a rulebook

The sources were written for C programs under a debugger, compilers and servers, and lockstep games. We are a
browser game in TypeScript and Rust compiled to wasm, drawing with WebGPU, on desks and phones, with one world
process sending state to every client, and built mostly by agents. A debugger breakpoint is rarely available to
an agent, a GPU fault arrives without a stack, and a phone dies without a word. Each rule says when it does not
apply. Challenge a rule by showing a case in our code where it misleads, and change this file. What does not
bend: a claim that something is fixed needs the original failure rerun, and a check that guards a fault must be
seen failing on the old code.

## Our ground truth

- **Units in traces.** `engine.pose` and keyframe poses are metres; the core, recorder vehicles, picks, rewind
  and `world.mjs` are cells (1 cell = 10 cm, `M = 10`). `G = 98.0` cells/s², `STEP = 1/120` s (`bodies/mod.rs`).
  San Francisco's arrival is about x 516,467, z 664,023 cells, where a world `f32` moves in steps of 1/32 cell in
  x and 1/16 in z; bodies now count from a floating `Origin` (#331).
- **What watches.** The flight recorder (`engine/page/recorder.ts`) is always on: 30 s of 5 Hz keyframes, events,
  edits, and 28 anomaly kinds (`AnomalyKind`), plus a crash breadcrumb in `localStorage` that survives a killed
  tab and becomes `unclean_exit` on the next boot. `scan.mjs` clusters inbox traces; `replay.mjs` replays one.
- **What does not.** Replay is not deterministic: 5 Hz inputs, wall-clock sleeps, unseeded `Math.random()` in
  page modules, no state hash. Rust panics reach JS as `RuntimeError: unreachable` with no message (`panic =
  "abort"`, no hook). WebGPU errors arrive through `uncapturederror` with no pass named (no error scopes at run
  time). There is no client–world checksum and no 3D debug draw. `memory_pressure` is silent on Safari.
- **What cuts.** `engine.off` (names like `taa`, `gi`, `restir`, `puffs`, `people`) and URL flags (`?taa=0`,
  `?heat=1`, `?scale=`, `?ahead=0`, `?scenario=&seed=`) switch subsystems off or pin them without code changes.
  The studio tools (`game_flight_recorder`, `game_debug` pause and step, `game_frame` heat, `game_eval`,
  `game_record_start`) observe a running session.
- **What guards.** `cd engine && npm run check` (`engine/test/all.mjs`, `--changed`, `--only`) runs the engine's
  checks; the root `npm run check` does not. A failing drawing check is rerun once alone, and only the rerun
  counts.

Details, symbols and re-check greps: [references/tools.md](references/tools.md).

## Rules

Each rule gives why, the chain of bugs it prevents, how to spot the root mistake in code or in a report, and when
it does not apply. Case numbers point to [references/cases.md](references/cases.md).

1. **Reproduce what was seen, then make it small and fast.** Agans's second rule is "MAKE IT FAIL"; Zeller's
   scientific debugging starts "Once we have reproduced and simplified the problem". *Why:* you cannot tell a fix
   from luck without a failure you can summon. *Chain:* a reproduction of something nearby passes while the real
   fault ships (case 8: `stress-memory.mjs` passed at 1705 MB while the owner's tab died at 2048). *Spot:* a fix
   PR whose "before" was never run; a repro that drives a scripted path when the report was ordinary play. *Ours:*
   pin what you can (`?at`, `?look`, `?hour`, `?scale`, `?scenario=&seed=`, `street.rng`), then cut time and
   area. *Does not apply:* a fault seen only by reading (case 1, case 9); then a probe that copies the arithmetic
   is the reproduction.

2. **Quit thinking and look.** Agans's third rule. *Why:* a theory built before looking fits the first facts and
   ignores the rest. *Chain:* a guessed fix moves the symptom and the real cause lives on. *Spot:* a diagnosis
   with no trace, number or frame quoted. *Ours:* read the recorder's keyframes and events before reasoning
   (`game_flight_recorder`), open frames full size, and when the process dies, record before the death (the crash
   box, #296). Learn fingerprints: `5.6e-45` is a small integer read as a float (case 2); a value that
   alternates every frame is two writers or a tie (cases 3, 5). *Does not apply:* when looking costs hours and a
   ten-minute probe can rule a whole class out; run the probe, then look.

3. **One hypothesis, a prediction that can fail, and one change at a time.** Zeller: "formulate a prediction that
   can support or refute the hypothesis. Ideally, the prediction would distinguish the hypothesis from likely
   alternatives." Agans: "CHANGE ONE THING AT A TIME". *Why:* two changes at once leave you unable to say which one
   worked. *Chain:* a pile of "fixes" lands, one of them breaks something else, nobody knows which. *Spot:* a fix
   PR touching several unrelated mechanisms "to be safe". *Ours:* the Ally device loss was proven by an A/B with the
   tmpfs quota filled in both arms and only the fix switched: before 1 of 1 lost, after 0 of 2 (case 6). Write the hypothesis and the
   prediction on the issue before the experiment. *Does not apply:* a known-bad mechanism you are replacing
   anyway; say so.

4. **Know what a measurement contains before you reason from it.** Gregg's USE method begins "by posing
   questions, and then seeks answers, instead of beginning with given metrics (partial answers)". *Why:* a metric
   named for one thing often holds another. *Chain:* a controller acts on the wrong cause and the fault looks like
   a tuning problem (case 4: `cpuMs` held the iOS swapchain wait, so dynamic resolution refused to drop). *Spot:*
   a timer that brackets a call which can block on another process or the GPU; a detector that fires for both
   our fault and machine load (`frame_stall`). *Does not apply:* a metric already split and checked, like
   `presentWaitMs` since #158.

5. **Divide and conquer: history, inputs, subsystems.** Agans's fourth rule. *History:* with a known-good
   commit, `git bisect run` finds the first bad one; exit 0 is good, 1 to 127 except 125 is bad, 125 skips, and
   anything else aborts (so `exit(-1)`, which leaves 255, aborts). *Inputs:* delta debugging halves the input
   until each remaining part is needed; best case `O(log₂ n)` tests, worst `O(n²)`. *Subsystems:* turn halves of
   `engine.off` on until the fault goes. *Chain:* without halving, an agent reads a PR that added a 716-line file and guesses
   (case 2). *Spot:* "I looked through recent changes" with no bisect log. *Does not apply:* a fault with no
   good version, or a bisect whose test step costs a cargo build and a GPU turn per step on a shared machine;
   then bisect inputs and subsystems first. Recipes: [references/method.md](references/method.md).

6. **Check the plug: the rig, the machine and the build before the game.** Agans's seventh rule;
   *The Pragmatic Programmer*: "It is rare to find a bug in the OS or the compiler ... The bug is most likely in
   the application." Both are true, in that order: check the harness first, then assume our code. *Why:* our
   checks run on busy shared machines, in throwaway profiles, under GPU turn leases. *Chain:* a harness fault is
   "fixed" in the game, adding guards that hide nothing real (case 6: a full tmpfs crashed Chromium's GPU process).
   *Spot:* a fault seen only under a test runner, only under load, or only on one machine; `again, alone:` lines.
   *Does not apply:* a fault the owner saw on his own phone; the rig is then his browser.

7. **A fault that changes when you look is a tie, a race or a clock.** *Why:* timing faults hide under
   debuggers, extra logging and quiet machines. rr's chaos mode exists because some races need a thread starved
   for a while, which picking "which runnable thread to run next" cannot produce. *Chain:* a flaky check is
   retried until green and the race ships. *Spot:* a fixed `sleep` before a read (the crash-box test "flaked
   once" until it waited for the event, case 8); wall-clock watchdogs without `visibilitychange` (case 9); a
   comparison of two values that jitter separately (case 3). *Ours:* reproduce under load on purpose, record
   the order of events, and wait on events, never on time. *Does not apply:* real-time budgets, where wall time is
   the thing under test.

8. **Fix the cause, then find its other sites; name a trigger-only fix as one.** Zeller: "The programmer creates
   a defect in the code, that, being executed, causes an infection in the program state, that, later on, becomes
   visible as a failure. To find the defect, one must reason backwards". *Why:* a symptom fix leaves the defect
   to infect the next feature. *Chain:* tennis, ragdolls and debris each get a special case for one `f32` rule
   (case 1). *Spot:* a clamp, retry or `if` added where the bad value appears, with no line about where it came
   from. *Ours:* after a fix, grep for the same rule elsewhere and list what the fix does not reach, as #331 did.
   When the cause is out of reach, removing the trigger is allowed, said plainly: "Why Metal fails that frame is
   still unknown; this removes the trigger" (case 7).

9. **Recovery must count and tell; it must not hide.** *Why:* our workers are re-hired on error, `frame()`
   catches and keeps drawing, and drawing checks are retried. Each is right for a player and wrong for a
   debugger if it is silent. *Chain:* a fault that recurs every second costs a worker re-instantiation each
   time, and the trace shows only slowness (#330: a column that always failed re-hired its worker in a tight
   loop). *Spot:* `catch {}` with no counter or note; a respawn with no backoff and no anomaly; two message kinds
   with one shape, so one is taken for the other (#330's replies that looked like a physics step). *Does not
   apply:* expected, bounded failures already counted elsewhere (`tile_load_failure`).

10. **Every fault becomes a check, and the check is seen failing on the old output.** AGENTS.md makes this a
    rule for every fault the owner finds; Zeller's after-the-fix list includes "Check your Tests" and "Add
    Assertions". *Why:* a check that passes on both versions guards nothing. *Chain:* the fault returns with the
    next refactor (#215 came back from a large unrelated PR). *Spot:* a new test that was never run against the
    parent commit; a check with no assertion (`core-time.mjs`); a threshold not placed between old and new
    (#320: old 751 px, new 198, limit 395). *Ours:* reproduce the reported geometry, not a nicer one (#348's
    smoke-grid test rebuilds the iPhone ping-pong). Register it in `all.mjs` and `changed.mjs`. *Does not apply:*
    a fault whose only check needs the owner's phone; then record the manual step on the issue.

11. **GPU faults: label everything, scope the suspect, read the lost reason.** A WebGPU error comes as "an error
    message ... that has no associated line number" (Jones), so give buffers, textures and passes labels and debug
    groups, and when hunting, wrap the suspect pass in `pushErrorScope('validation')` and pop it synchronously, never
    across an `await`. Device loss has one useful field: `reason` is `'destroyed'` or `'unknown'`; do not parse
    the message. Chrome kills a GPU process whose driver stalls "10 seconds or so", and WebKit tears down `RemoteGPU`
    (`device.lost` `reason: 'destroyed'`) when lazy Metal pipeline compilation on the serial `WebGPU work queue`
    exceeds its 15 s IPC stream timeout (throwing synchronously from `getMappedRange()` if unguarded; use
    `readMappedTimestampBuffer` in `engine/probe/gpu.ts`). Test loss with `device.destroy()`
    or `about:gpucrash`. *Spot:* unlabeled resources, `await` between push and pop, logic on message text.
    Recipes and our history: [references/faults.md](references/faults.md); device and timing traps: `raw-webgpu`.

12. **Wasm faults: get the message, and know which buffer you read.** Without a hook a Rust panic is just
    "RuntimeError: Unreachable executed"; a panic hook runs "with both the aborting and unwinding runtimes", so
    one can record the message and location even under our `panic = "abort"`. "Every call to grow will detach any
    references to the old buffer, even for grow(0)!": a view made before a growing call reads zero bytes. A view of
    the wrong type over the right bytes is the other classic (case 2). *Spot:* a typed array built before an
    export that can allocate; `f[...]` where the writer used `u32`. *Ours:* after a trap on the main thread the
    instance keeps running on half-written state; treat any trap as fatal for the analysis.

13. **Phone faults: reproduce the budget, not the phone.** An iPhone tab dies at 2048 MB of WebContent with no
    error; WebGPU memory counts against it (`webkit-footprint`). *Why:* desktop Chrome has headroom that hides
    the fault. *Ours:* the crash box survives the kill; `phone-memory.mjs`, `drive-soak` and `chaos-soak`
    reproduce in desktop Chrome with phone sizes and a budget; `memory_pressure` is silent on Safari, so do not read its
    absence as health. *Spot:* a phone fix measured only on desktop totals.

14. **Desync: we send state, so find the first divergence of what is sent.** Fiedler: "Because we send state,
    we don't need perfect determinism to stay in sync"; the cost is "a lot of time tracking down sources of
    extrapolation divergence and pops." Riot found that "only the first divergence really matters". *Ours:* the
    world process is the authority; no checksum exists, so to hunt a desync, log what the client applied against
    what `world.mjs` sent, per frame, and diff to the first difference. *Spot:* a page deciding something
    gameplay-visible from its own simulation. *Does not apply:* lockstep, which we do not run.

15. **Agents debug badly in three known ways.** (a) They confirm their own hypothesis: a check written by the
    builder passes for the builder's reason. (b) They declare it fixed without rerunning the original failure;
    Agans: "IF YOU DIDN'T FIX IT, IT AIN'T FIXED". (c) They change the test, threshold or tolerance until it
    passes. *Spot:* a diff that touches a test's expected value and the code in the same commit with no before
    run; "should fix" in a report; a raised limit with no measurement. *Ours:* get a fresh view (Agans's eighth
    rule): an agent that did not build the fix reruns the reproduction and reads the check. Keep an audit trail
    (Agans's sixth) on the issue: what you ran, what you saw, in order.

16. **The debugging tools must tell the truth.** A tool whose description disagrees with its code sends the
    next agent down a false path. *Spot:* a tool description claiming features or detector counts that drifted from its
    code (before #391, `game_flight_recorder` said "16 passive anomaly detectors" when there were 23, and `game_debug`
    promised a plugin reload it did not do). A detector whose threshold fires on machine load
    must say so in the anomaly. A state name must mean what a reader assumes: `engine.settling` means blast
    replies pending, not a built world (fixed in #391 via `isWorldSettled`). A tool that answers `ok` must have checked the effect; read the
    effect back yourself before you trust it. *Does not apply:* never; fix the description or the code.

## Review rubric

This rubric is a floor, not the list of what to look for. In batch 1, reviewers handed a list found less than
reviewers who read the code with their own questions. Read the code first, then use this to check you missed
nothing. Scope for a sweep of this lane: error surfacing and recovery paths in `engine/page` and
`engine/probe/gpu.ts`, the studio tools (`engine/studio/`, `engine/page/studio/`), the test harness
(`engine/test/kit.mjs`, `all.mjs`, `changed.mjs`) and the recorder, scanner and replay.

1. Every `catch`, `onerror`, `.catch(`, `lost.then` and `{ failed }` path: does it count, note or raise an
   anomaly, and is there a backoff? (Rule 9.)
2. Every recovery or retry: can it turn a persistent fault into a silent slowdown? (Rules 7, 9.)
3. Every message protocol: can two kinds be mistaken for each other? Are typed views over shared words the type
   the writer used? (Rules 9, 12.)
4. Every measurement and detector: what does it actually contain, and can load or another subsystem trip it?
   (Rules 4, 6.)
5. Every check in scope: does it assert, wait on events rather than sleeps, and would it fail on the code before
   the fix it guards? (Rules 7, 10.)
6. GPU: labels, error scopes in hunts, the lost reason, nothing parsed from messages. Wasm: views after growing
   calls, panic visibility. (Rules 11, 12.)
7. Tool descriptions and docs against their code. (Rule 16.)

Report each finding as `file` and symbol, the rule, the quoted line, what a player or a debugging agent would
see, the smallest fix, and how sure you are. Classes: **bug** (wrong now), **blind spot** (a fault of this kind
would be hidden or misattributed), **design choice** (deliberate; name what would replace it). A finding not tied
to a line is a question.
