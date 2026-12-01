# The JS ↔ wasm edge and worker messages

Read with [../SKILL.md](../SKILL.md) rules 3, 4, 12 and 13. Memory views, `memory.buffer` detaching on growth and
one instance per worker are `rust-wasm-core`; NaN and infinity crossing the edge are `simulation-numerics` rule 9.
This file is about what happens when something goes wrong on the way across.

## The path of one call

1. The page posts a message to a worker (`mover.ts` `Ask`, `worker.ts` asks). Structured clone copies it;
   transferables move.
2. The worker calls an export: numbers in, a number or an address out. Bulk input is written into memory the
   core handed out first (`edits_room`, then a typed-array view at the address it returned).
3. Inside, the export borrows `INSTANCE` (`with_borrow_mut`), does the work, and returns.
4. The worker reads the result from memory and posts an answer, or posts `{ failed }` from its `catch`.
5. The page applies the answer, or handles `failed`.

Each step has its own way to fail. A review of a change at the edge follows one call through all five.

## What a trap does (measured)

`engine/core` builds with `panic = "abort"`, so a panic in the wasm build is a trap. The host sees a
`WebAssembly.RuntimeError` thrown from the export call. Nothing on the Rust side runs after it: no `Drop`, so a
`RefCell` borrow taken by `with_borrow_mut` is never released.

Experiment, 2026-12-01, Node `v26.12.0` (V8), a hand-assembled module that sets a "borrowed" word on entry,
traps between setting and clearing it, and exposes a getter:

```
ok call, flag = 0
trap: RuntimeError unreachable | flag after = 1
next call also traps: RuntimeError
```

So the instance survives the trap, its memory keeps whatever half-done state the panic left, and the next call
that borrows `INSTANCE` panics again (std's `RefCell::borrow_mut` panics when the value is already borrowed; see
[../sources.md](../sources.md)). **After any trap, the instance is poisoned. Replace it, and rebuild its state
from the source of truth.** Catching the error and calling again is never a recovery.

What the code does today (at `f6c6b401`):

| Where | On a failed call | Gap |
|---|---|---|
| `worker.ts` (sector maker) | `catch` posts `{ failed }`; `world.ts` `hire` backs off that column, terminates the worker and hires a new one | none known: the instance is replaced |
| `mover.ts` (bodies) | `catch` posts `{ failed }`; `main.ts` notes it and calls `loseMover` only if 2 s passed since the last replacement (`moverFailedAt`) | a mover that traps within 2 s of being hired is kept, poisoned, until a failure after the window; meanwhile nothing moves and only `report.notes` says why |
| `mover.ts` `onmessage` | `queue.then(() => handle(...)).catch(() => {})` | an error thrown outside `handle`'s own `try` is dropped |
| `world.mjs` (multiplayer host) | `fail` sets `stopped` and rethrows; `serve.mjs` logs "the world stopped" on the thread's `error` | stopping is deliberate (better than running on a poisoned core), but questions already sent to the thread are never answered and the realm never counts as idle, so it answers 503 until the server restarts (#398) |

## Rules for the edge

- **Validate at the door.** Every length, count, index and enum value that comes from the host is checked at the
  top of the export, and a bad one returns an error value (`0`, `-1`, or a status the export documents). An
  index into a `Vec` sized by the host is the commonest way for a host bug to become a trap.
- **One typed view of the exports.** Today `interface Core` is written by hand five times: `page/mover.ts`,
  `page/worker.ts`, `page/wand.ts`, `page/bay.ts` and `player/stage.ts`. A changed Rust signature compiles on both sides and breaks at runtime: the type checker reads the
  hand-written interface, not the wasm. Keep one `Core` type in one module, and when an export changes, change
  it there in the same commit. A small `node` test that instantiates `core.wasm` and compares
  `WebAssembly.Module.exports` names against the type's keys catches drift.
- **Numbers carry no units or meaning across.** `bodies_advance(dt)` cannot tell seconds from milliseconds, and
  `living_motor(id, n)` cannot tell an id from a count. Name parameters with their unit in both the Rust and the
  TS signature (`dt_s`, `cells`), and keep argument order identical.
- **Status codes are part of the API.** If an export returns `0` for both "nothing to do" and "failed", the
  caller cannot tell them apart (SKILL rule 2). Give failure its own value.
- **Answers say which world they belong to.** The mover tags answers with `age` (`moverAge`) so an answer from
  before a reset is dropped. Any new message that can outlive a reset carries the same tag.

## Worker messages

- A message type with variants is a discriminated union (SKILL rule 12). `Ask` in `mover.ts` is the counter
  example: about 30 optional fields, dispatch by a `?:` chain whose order decides which of two set fields wins.
- `postMessage` data is `unknown` on arrival. The receiving side either owns the type (same module imported on
  both sides) or checks it.
- A worker that dies of out-of-memory says nothing; `main.ts` pings the mover and treats `moverPatience` (10 s)
  of silence as death. Any new worker needs the same: an `error` handler, a `messageerror` handler, and a
  liveness check if it can die silently.
