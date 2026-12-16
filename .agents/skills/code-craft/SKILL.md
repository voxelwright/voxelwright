---
name: code-craft
description: How to write Rust and TypeScript in Voxelwright so that mistakes cannot hide, beyond speed. Rust - ownership, panics (a panic in our wasm kills the instance), types that rule out illegal states, `as` casts and overflow, `unsafe` at the wasm edge, modules, tests and property tests, Clippy. TypeScript - strict flags, discriminated unions and exhaustive checks, structural-typing traps, `any` and casts, async errors and unhandled rejections, Node's type stripping, module boundaries. Both - one owner per rule, honest state names, failures that never turn into successes. Load before writing or reviewing code in engine/core, engine/page, engine/*.mjs or engine/rules, before adding a wasm export or a worker message, or before a sweep review of language craft.
---

# Code craft in Rust and TypeScript

Version 1, 2026-12-01 (#362, part of #304). A discipline skill: judgment about how code holds up, not a
style guide. Speed is `performance`. The toolchain, how a page loads wasm and memory views are
`rust-wasm-core`. Floats, NaN at the edge, time steps and determinism are `simulation-numerics`. Serving `.ts`
through Node's stripper is in `raw-webgpu`. Vectors, frames and quaternions are `game-math`.

Every claim about Rust, TypeScript or Node below comes from a page that was opened and is listed in
[sources.md](sources.md). Depth is in `references/`; read only the file the task needs:

- [references/rust.md](references/rust.md): panics and the trap, casts and overflow, ownership shapes for a
  game core, `unsafe` and its comments, modules, tests and property tests, Clippy.
- [references/typescript.md](references/typescript.md): strict flags, unions, structural traps, casts, async
  errors, type stripping, module boundaries, tests.
- [references/edges.md](references/edges.md): the JS ↔ wasm edge and worker messages, end to end: what crosses,
  what a trap does, what the page does next.

## Not a rulebook

The sources were written for libraries with users, long-lived services and teams of people. Voxelwright is a
from-scratch game engine with no dependencies in its core, built mostly by agents, run in browsers and on phones,
with one owner and no customers. Some rules bend here: a game can drop a frame's work where a bank cannot drop a
payment, and a crate nobody else links needs no semver care. Each rule says when it does not apply. To challenge
one, show the case in our code and change this file. What does not bend: the language semantics (what `as`, a
panic, `RefCell` or an unhandled rejection actually do) are facts, not opinions.

## Our ground truth

Checked against the code at `f6c6b401` (2026-12-01). The code wins if it has moved.

- **The Rust core** (`engine/core`): edition 2024, `crate-type = ["cdylib", "rlib"]`, no dependencies.
  `[profile.release]` sets `panic = "abort"`, `lto`, one codegen unit (`[profile.fast-wasm]`, the local `build.mjs` default,
  inherits it with `opt-level 2`, no LTO and 16 units); it leaves `overflow-checks` and
  `debug-assertions` at their release defaults (off). There is no `[lints]` table, no Clippy config file and no
  crate-level `#![deny]`/`#![allow]`. About 64,500 lines outside `#[cfg(test)] mod tests` in 37 files;
  `engine/core/src/bodies/living/` was split out of a 9,000-line monolith into typed archetypes (`mod.rs`, `vehicle.rs`, `walker.rs`, `flyer.rs`, `surface.rs`, #1497; the bodies module was one 20,019-line file before #661 split it into `bodies/`). About 740 `#[test]`s (December 2026, after #679 pruned them), all unit tests inside the files, plus one integration test, `tests/probe_shift.rs`, that reruns them with every origin shifted; no property-test crate.
- **How it is checked.** CI's `engine-core-build` job compiles the lib test binary once (test profile, `opt-level = 2`,
  overflow checks on; no debug info or ThinLTO, with incremental Cargo target caching) and shares it with `engine-core`,
  which runs the lib tests as is and under `PROBE_SHIFT`, split over twelve shards by `scripts/core-tests.mjs`; both
  and Clippy are skipped when `engine/core` is untouched on a PR or matches a run that passed. `engine/test/all.mjs` runs `cargo test --release`, which builds without overflow checks.
  **Clippy runs on `engine/core` in CI** (`engine-core-clippy`: `cargo clippy --locked --all-targets -- -D warnings` and `--no-default-features --lib -- -D warnings`, configured via `[lints]` in `engine/core/Cargo.toml`, #1499) as well as on `master/`. CI's `engine-types` job
  runs `node core/gen-abi.mjs --check` and `npx tsc --noEmit` on `engine/`.
- **The wasm edge.** 465 exports, `#[unsafe(no_mangle)] pub extern "C" fn` over numbers and addresses, split across per-subsystem `engine/core/src/ffi/*.rs` modules plus focused FFI modules (`melee_ffi.rs`, `water_ffi.rs`, `source_gate.rs`, `crash_field.rs`, `hero_*.rs`, `bay/{sidewalks,street_faces,wall_planes}.rs`, `abi_check.rs`), with a single generated `engine/page/core-abi.d.ts` contract (`engine/core/gen-abi.mjs`, verified by `test/ffi-abi.mjs`) retiring hand-maintained `interface *Core` subsets (#1499). Bay pack state lives in one unified `BayState` struct (`bay/state.rs`) with atomic `clear()`/`reset()`, and shared 3D math/hashers live in `math.rs` and `hash.rs`.
- **Panics in non-test Rust:** about 40 `.unwrap()`, no `.expect(`, plus every slice index and every `RefCell`
  borrow. About 3,000 `as` casts to 8-, 16- and 32-bit integers and `usize`/`isize`.
- **The page** (`engine/page`, 197 `.ts` files, about 130,000 lines): served by `engine/serve.mjs` through
  `stripTypeScriptTypes` (Node `v26.12.0` on knz-omarchy), never compiled. `engine/tsconfig.json`: `strict`,
  `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `allowJs`, `skipLibCheck`; not
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride` or
  `noFallthroughCasesInSwitch`. `allowJs` is on but `checkJs` is not, and no file has `// @ts-check`, so
  **no `.mjs` file is type-checked**: not `engine/world.mjs` (the multiplayer host, 1,859 lines), not
  `engine/rules/*.mjs`, not `serve.mjs` or `engine/test/*.mjs` even though `include` names them.
- **Escape hatches in `engine/page`:** 118 `as unknown as`, 20 `as never` (19 in `main.ts`, now split under `main/`), no `as any`, 9
  `: any` (all in `models.ts`), no `@ts-ignore`; 42 `.catch(() => {})`; 123 `Math.random()` calls.
- **Worker messages.** `mover.ts` `AskFields` is one interface of about 30 optional fields (`blast?`, `tick?`,
  `cleave?`, `spawn?`, ...). Since #398 `Ask` lets through at most one primary of them (`blast`, `release`,
  `cleave`, `combat`, `ball`, `spawn`, `figure`, `ragdoll`, `tick`), and `handle` does every order and edit first,
  then picks the primary with a chain of `ask.x ? … : ask.y ? …`; it is still not a tagged union. The wasm
  exports are typed by hand five times: `interface Core` in `page/mover.ts`, `page/worker.ts`, `page/wand.ts`,
  `page/bay.ts` and `player/stage.ts`, each a different subset.
- **When a core call fails.** `worker.ts` and `mover.ts` catch around every call and post `{ failed }`.
  `world.ts` `hire` answers a failed sector worker by backing off that column and replacing the worker (and
  stops handing new workers its other `core` URL after three failures); makers lost to `onerror` one after another
  are hired again 0, 1, 2, 4 ... 30 s later. A mover that fails marks itself dead and closes; `main/physics-bridge.ts` replaces it on
  every failure (`loseMover`), at once and then, while none takes a clean step, 1, 2, 4 ... 30 s later, as it does a
  shadow (`worker-recovery.ts` `rehireDelay`, #398).
  `world.mjs` is fail-stop: `fail` sets `stopped` and rethrows, and `serve.mjs` logs "the world stopped".

The offline normal-map transfer in `engine/core/src/car_normals.rs` is an example of a checked buffer interface. The host requests capacity, obtains fresh typed views and checks the solve result before reading the map. Its three exports belong only to `offline-tools`. Regenerate `engine/page/core-abi.d.ts` after a signature change. The separate `engine/core/car-fair` command uses native threads and has its own `cargo test --locked` run.

## Rules

Each rule: why, the chain it prevents, how to spot the root mistake, when it does not apply.

### Both languages

1. **One owner for each rule** (AGENTS.md). A fact about the world (a unit, a convention, a message layout, a
   hash) is written once and imported. *Why:* two copies agree on the day they are written and drift after.
   *Chain:* the copy that was not updated keeps compiling; the bug shows far from the change, as a mismatch
   between workers, or between Rust and the page. *Spot:* the same signature written by hand in two files
   (`interface Core` ×5; vector and quaternion helpers re-declared in 14 Rust files and several page files);
   a constant copied with a comment "same as in …". *Does not apply:* a two-line helper copied into a hot
   module to keep it free of imports, when a test pins both copies to the same answers.

2. **Name the state for what was checked, not what was hoped.** `done`, `ok`, `ready`, `verified` mean the
   check ran and passed. *Why:* the next reader trusts the name. *Chain:* a step marked `done` because it was
   *sent* is skipped on retry; a world reported `ready` before its sectors arrive draws holes and blames the
   renderer. *Spot:* a flag set before the awaited thing finishes; a boolean that covers both "not asked" and
   "asked and failed"; `sent`/`asked` states missing from a state machine. *Does not apply:* never.

3. **A failure never turns into a success.** A failed or interrupted action is reported as failed, retried
   with reconciliation, or dropped on purpose with the reason in a comment (AGENTS.md). *Why:* a swallowed
   error leaves the world in a state nobody chose. *Chain:* `catch {}` returns an empty answer, the caller
   draws "nothing to draw", the edit is lost, and the next edit applies to the wrong world. *Spot:*
   `.catch(() => {})`, `catch { }`, `Err(_) => {}`, `unwrap_or_default()` on a result that means "the call
   failed", an empty array returned on failure where an empty array is also a valid answer. *Does not apply:*
   best-effort work whose loss is harmless and named (a cosmetic sound that failed to load), when the code says so.

### Rust

4. **In our wasm a panic is the end of the instance; design for it.** With `panic = "abort"` a panic on
   `wasm32-unknown-unknown` becomes a trap, and the host sees a `WebAssembly.RuntimeError`. Nothing unwinds: a
   `RefCell` borrowed when the panic hit stays borrowed, so every later call into that instance that borrows
   `INSTANCE` panics again. *Chain:* one bad index in a rare path → the worker keeps posting `failed` → if the
   host keeps the instance, every later call fails → the world stops moving with no error on screen. *Spot:*
   `unwrap()`, slicing and `[i]` on lengths that come from the host, `RefCell` borrows nested through two
   exports, a host `catch` that keeps the instance. *Do:* validate host input at the export and return a code;
   replace the instance on any trap (see [edges.md](references/edges.md)). *Does not apply:* tests and native
   tools, where a panic is the right answer.

5. **`as` is a conversion with silent rules; overflow wraps in release.** Float to integer `as` saturates and
   turns NaN into 0; integer narrowing keeps the low bits; release builds (and `cargo test --release`) wrap on
   overflow without a word. *Chain:* a coordinate at San Francisco scale cast to `i16` or `u16` wraps to a
   cell on the other side of the map; a NaN position becomes cell 0 and a body teleports to the origin
   instead of failing. *Spot:* `as u16`/`as i16`/`as u8` on positions, sizes, counts or ids;
   `as usize` on a value that may be negative; `(a - b) as u32`. Use `try_from`, an explicit clamp with a
   reason, or `wrapping_*`/`checked_*` that says which you meant. *Does not apply:* hashes and codecs that
   want wrapping, written as `wrapping_mul` (as `hash.rs` does).

6. **Make illegal states unrepresentable.** An enum with data, not a struct of flags and sentinel numbers; a
   newtype for a unit or a frame when mixing them is a real risk. *Chain:* `kind: u8` where 0 means "none",
   "air" and "not loaded" in different files; a `bool` pair with a fourth state nobody handles. *Spot:*
   `Option`-like sentinels (`-1`, `u32::MAX`, `0`), comments that say "only valid when …", `match` with `_ =>`
   over our own enum. *Does not apply:* the export layer, which can only pass numbers; convert to the enum at
   the first line inside the export.

7. **Ownership: borrow narrowly, hand out ids, not references.** Bodies, joints and contacts refer to each
   other by index or id; functions take `&mut` to the part they change (split borrows), not to the whole
   `Instance`. *Chain:* a function that takes `&mut Instance` "for convenience" cannot be called while any
   part is borrowed, so the next feature adds a clone, a `RefCell` or an `unsafe` to get around it. *Spot:*
   `.clone()` of large `Vec`s to satisfy the borrow checker; `Rc<RefCell<_>>` in core data; a stored index
   into a `Vec` that is also `swap_remove`d. *Does not apply:* a one-off tool.

8. **`unsafe` carries its proof.** Each `unsafe` block states, in a `// SAFETY:` comment, the invariant that
   makes it sound, and the code around it keeps that invariant. *Chain:* `from_raw_parts` over a pointer into a
   `Vec` that a later call reallocates; a raw copy whose length comes from the host. Undefined behaviour does
   not fail where it happens. *Spot:* `unsafe` without `SAFETY` (two today, in `fine.rs`), pointer + length pairs held
   across calls that allocate. `#[unsafe(no_mangle)]` carries a proof obligation too: its symbol name must be
   unique across everything linked; for us, one crate with no dependencies, that is "no two exports share a
   name". *Does not apply:* test code, where a wrong `unsafe` fails a test rather than a player.

9. **Keep the crate legible: privacy is the map.** `pub` means "other modules rely on this". Default to private
   or `pub(crate)`; split a file when it holds two responsibilities, not when it is long. *Chain:* every item
   in `lib.rs`'s `pub mod`s is reachable from every other module, so an internal helper becomes a
   dependency of five modules and its invariant can no longer change. *Spot:* `pub` fields that must stay in
   step (a length and its buffer); a 10,000-line file whose sections share no state. *Does not apply:* the
   export functions, which must be `pub extern "C"`.

10. **Test the invariant and the failure, and let the computer pick the cases.** A unit test pins one case; a
    property test states a law (decode ∘ encode = id; a ray never skips a solid cell; a split keeps mass) and
    checks it over many generated inputs. We take no dependencies, so a property test here is a seeded loop
    over `hash.rs` inputs that prints the seed on failure. *Chain:* a codec that round-trips every hand-picked
    case and fails on a sector edge. *Spot:* tests only for the happy path; no test that feeds an export bad
    host input. *Does not apply:* pure tuning numbers, which a test cannot judge.

11. **Clippy is a reviewer we do not run.** Its `correctness` and `suspicious` groups flag code that is wrong or
    very likely wrong. *Chain:* every lint ignored now is a finding a human reviewer must make by hand. *Do:*
    add a `[lints]` table to `engine/core/Cargo.toml` with the default groups plus a short list chosen for us
    (see [rust.md](references/rust.md)) and run it in CI. *Does not apply:* `pedantic` wholesale: its cast lints
    would flag about 3,000 casts, most deliberate, and a lint everyone silences teaches nothing.

### TypeScript

12. **A union, not a bag of optionals.** A message, a state or a result with variants is a discriminated union
    with a literal tag, and the code that handles it ends in an exhaustive check (`const _: never = x`).
    *Chain:* `Ask` had about 30 optional fields; nothing stopped `{ blast, ball }` in one message, and `handle`
    quietly did one of them by the order of its `?:` chain (#398 now refuses two primaries in the type). A new variant compiles and is ignored. *Spot:*
    interfaces where most fields are optional and only one is meant to be set; `if (x.a) … else if (x.b)`
    dispatch. *Does not apply:* option bags where any combination is meant (`{ fov?, pitch? }`).

13. **Casts are claims nobody checks.** `as`, `as unknown as`, `as never` and `!` tell the compiler to stop
    looking; nothing checks them at runtime. Data from outside (worker messages, JSON, `fetch`, wasm memory,
    `localStorage`) is `unknown` until a check makes it a type. *Chain:* `far as never` makes a remote world
    type-check as a local mover; a field renamed on one side is `undefined` on the other and becomes `NaN` in a
    position. *Spot:* the counts in the ground truth; `JSON.parse(...) as T`. *Does not apply:* a cast that
    narrows what the code just checked, with the check on the line before.

14. **Every promise is awaited, returned, or handed to a named handler.** A rejection nobody handles fires
    `unhandledrejection` in a browser (the flight recorder, `recorder.ts`, logs it on the page's window; the
    workers have no listener), and since Node 15 is raised as an uncaught
    exception in Node. *Chain:* a fire-and-forget `void load()` fails, the page waits for it forever; in
    `world.mjs` an unhandled rejection ends the world thread, and `serve.mjs` marks the world stopped for every
    player.
    *Spot:* `void f()` where `f` can reject; `.catch(() => {})`; `async` callbacks passed where a sync
    callback is expected (`forEach`, `setInterval`, event handlers); `Promise.all` where one failure should not
    cancel the rest. *Does not apply:* `void` on a promise whose function catches everything itself, said in
    its doc comment.

15. **What the stripper runs is what `tsc` never saw.** Node removes types and checks nothing; only `tsc` in CI
    checks, and only the `.ts` files `include` names (`.mjs` is not checked without `checkJs`). *Chain:* a `.mjs` module (`world.mjs`, `rules/*.mjs`) calls a
    page function with the wrong argument order and nothing complains until it runs. *Spot:* new `.mjs` files
    with logic; JSDoc types in `.mjs` that nothing reads. *Does not apply:* small scripts run by hand.

## Review rubric

The rubric is a floor, not the list of what to look for. Read the code as a whole first; in batch 1, reviewers
handed a checklist found fewer defects than reviewers given none (#304, the former sports-module test of
2026-12-01). Then check at least:

1. **Edges:** for each export or message touched, what the host sends, what the core validates, what a trap
   does to the instance, and what the page does with `failed` (rules 3, 4, [edges.md](references/edges.md)).
2. **Conversions:** every `as` on a coordinate, size, count or id; every overflow in release (rule 5).
3. **States:** every flag or state name against what was checked (rule 2); every sentinel against an enum
   (rule 6); every message type against a union (rule 12).
4. **Failure paths:** every `catch`, `.catch`, `Err(_)`, `unwrap_or*` and `void` promise (rules 3, 14).
5. **Owners:** any fact written twice (rule 1); any cast standing in for a check (rule 13).
6. **Unchecked code:** logic in files `tsc` does not cover (rule 15), `unsafe` without a proof (rule 8).

Report each finding as `file:line`, the class (**bug**: wrong now; **chain risk**: works now, breaks with the next
feature; **design choice**: deliberate, worth revisiting), the rule, the quoted line, what a player or a builder
would see, the smallest fix, and how sure you are. A finding without a line is a question.
