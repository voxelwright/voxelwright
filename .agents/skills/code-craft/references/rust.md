# Rust craft for the engine core

Read with [../reference.md](../reference.md) rules 4 to 11. Quotes are from pages listed in [../sources.md](../sources.md).
How the crate is built and loaded is `rust-wasm-core`; hot-loop speed is `performance`.

## Panics, `Result` and the trap

- The Rust book's rule: return `Result` "when failure is expected"; panic when "some assumption, guarantee,
  contract, or invariant has been broken", because "a contract violation always indicates a caller-side bug".
  It also says `unwrap`/`expect` belong in "examples, prototype code, and tests", and that in production code
  "most Rustaceans choose expect rather than unwrap" so the message says why it cannot fail.
- **How that bends for us.** Inside the core, a broken invariant is still a panic. At an export, the caller
  is JavaScript, which cannot receive a `Result`; a panic there is not "the caller's bug, reported" but a dead
  instance (SKILL rule 4, [edges.md](edges.md)). So host input is validated at the export and turned into a
  return code; panics stay for invariants the core itself owns.
- `wasm32-unknown-unknown` is "compiled with -Cpanic=abort" by default, and our release profile says so too.
  `std::process::abort` runs no destructors, and "panic! and abort are similar" under `panic = "abort"`.
  On wasm the abort is the `unreachable` instruction, which "causes an unconditional trap"; the host sees
  "RuntimeError: unreachable executed" (Rust and WebAssembly book). There is no panic hook in the core, so the
  message is all the host gets. A `catch_unwind` cannot help: it "only catches unwinding panics, not those that
  abort the process" (`std::panic::catch_unwind`).
- Native tests are different: Cargo's "Tests, benchmarks, build scripts, and proc macros ignore the panic
  setting", so `cargo test` unwinds and reports. A test that passes natively says nothing about whether the
  same input traps the wasm build.
- **Spot in review:** `unwrap()` and slice indexing on a path reachable from an export; `with_borrow_mut` inside
  a function another export calls while already borrowed (`RefCell::borrow_mut` "Panics if the value is
  currently borrowed"; `try_borrow_mut` returns `BorrowMutError` instead).

## Casts and overflow

- Float to integer `as`: "round the float towards zero", "NaN will return 0", out-of-range values "including
  INFINITY, will saturate". Integer to smaller integer: "will truncate". Same size: "a no-op" (two's
  complement). All from the Rust Reference, operator expressions.
- Overflow: "Integer operators will panic when they overflow when compiled in debug mode." In release, "Rust
  performs two's complement wrapping", and "Relying on integer overflow's wrapping behavior is considered an
  error" (the book). Signed `MIN / -1` and `MIN % -1` panic "even when -C overflow-checks is disabled".
- Profiles: Cargo's release defaults are `debug-assertions = false`, `overflow-checks = false`; the dev profile
  has `overflow-checks = true` and the test profile `inherits = "dev"`. "The --release flag is equivalent to
  --profile=release." So CI's `cargo test --locked` checks overflow, and `engine/test/all.mjs`'s
  `cargo test --release` does not.
- **What to write instead.** `i32::try_from(x)` when out of range is an error; `x.clamp(lo, hi) as T` when
  clamping is the intent, with the reason; `wrapping_*` in hashes and codecs (as `hash.rs`); `checked_*` when
  overflow means bad input. A `debug_assert!` documents an invariant but is off in release.
- **Our cases that matter.** World coordinates reach about 664,000 cells in z (San Francisco), beyond `i16` and
  `u16`. Sector and pack indices computed as `(a - b) as u32` from signed coordinates wrap when `a < b`. A NaN
  position cast with `as i32` becomes cell 0, a valid cell far from the city (NaN guards themselves are
  `simulation-numerics` rule 9).

## Types that rule out bad states

- API Guidelines: "Newtypes can statically distinguish between different interpretations of an underlying
  type" (C-NEWTYPE); "Core types like bool, u8 and Option have many possible interpretations. Use a deliberate
  type" (C-CUSTOM-TYPE); "Rust code should enforce the validity of input whenever practical", pushing "the costs
  to the boundaries" (C-VALIDATE).
- The book: "Matches in Rust are exhaustive", and encoding states as types makes "invalid states … impossible
  because of the type system". A `_ =>` arm over our own enum throws that away: a new variant compiles and lands
  in the wildcard. `#[non_exhaustive]` "has no effect" inside the defining crate, so it is no use to us.
- **Where to spend it.** Newtypes pay where two numbers of the same type are mixed in practice: cells against
  metres, a body id against an index into `list`, a world coordinate against a sector-local one. They do not pay
  for every `f32`. At the export layer convert raw numbers to these types on the first line.

## Ownership shapes for a game core

- Prefer indices or ids into owning `Vec`s over references between objects; a stored index is only valid while
  nothing `swap_remove`s or reorders that `Vec`, so a generation counter or a stable id map is needed once items
  are removed.
- Split borrows: pass `&mut self.bodies` and `&self.ground` to a free function instead of `&mut self`. A function
  that wants all of `Instance` forces callers to drop every other borrow first.
- `thread_local!` gives only `&T` ("a type such as Cell or RefCell is typically used"), so all state access is
  through `RefCell` and a re-entrant borrow is a runtime panic, not a compile error.
- `.clone()` of a big `Vec` added to quiet the borrow checker is a smell for a missing split; it also doubles
  memory on phones (`performance`).

## `unsafe`

- "unsafe only means that avoiding undefined behavior is on the programmer"; code is *sound* when no safe
  caller can cause UB through it (Rust Reference). Safety "is non-local", and "the only bullet-proof way to limit
  the scope of unsafe code is at the module boundary with privacy" (Rustonomicon).
- `slice::from_raw_parts` needs the pointer "non-null, valid for reads for len * size_of::<T>() many bytes … properly
  aligned", the whole range "contained within a single allocation", and the memory unchanged for the slice's
  lifetime. A pointer into a `Vec` is invalid after anything that may grow that `Vec`.
- Edition 2024: references to `static mut` are denied by default (`static_mut_refs`), `extern` blocks must be
  `unsafe extern`, and `no_mangle` must be written `#[unsafe(no_mangle)]` because symbol names share "a global
  namespace" and a collision is unsound. Every export carries that obligation: no two exports may share a name.
  With one crate and no dependencies it is easy to keep, but it is a real proof, not syntax.
- Not UB, per the Rustonomicon: deadlock, leaks, integer overflow and aborting are "safe". They are still bugs.
- **Today:** 14 `unsafe { }` blocks outside tests, all but two (in `fine.rs`) with a `// SAFETY:` comment.
  `water_ffi.rs`'s `water_sdf_build_brick` is a safe `extern "C" fn` that copies into a caller's pointer;
  `melee_ffi.rs`'s `melee_pose` shows the right shape (`pub unsafe extern "C"` with `# Safety`).
- **Write:** `// SAFETY:` above each block, naming the invariant (who owns the memory, why the length is right,
  why nothing reallocates meanwhile). Keep the block in a small private function with safe callers.

## Modules and visibility

- "By default, everything is private"; `pub(crate)` "makes an item visible within the current crate",
  `pub(super)` to the parent (Rust Reference). Child modules hide their details from parents, and "struct fields
  follow the general rule of everything being private by default" (the book).
- `lib.rs` declares 25 of its 27 modules `pub mod` (only `melee_ffi` and `water_ffi` are private). Nothing
  outside the crate links it, so that `pub` guards nothing; it only widens what every module may lean on.
- Split a big file along state, not length: a part that owns its own data and invariants becomes a module with
  private fields and a few methods. `bodies.rs` (10,970 lines) already moved living motors, carving, hulls and
  pile-ups to `bodies/`; continue along the same seams.

## Tests and property tests

- Unit tests sit in `#[cfg(test)]` modules and "can test private interfaces"; integration tests in `tests/` use
  "only the public interface" (the book). Doc examples run under `cargo test`.
- A property test states a law over generated inputs; proptest and QuickCheck then shrink a failure to a
  "minimal test case". We take no dependencies, so write the loop by hand: draw inputs from `hash::hash` with a
  seed, run the law for a few thousand seeds, and print the seed and the input on failure. No shrinking; keep
  generated inputs small so failures are readable.
- Laws worth stating here: decode(encode(x)) = x for every codec; a grid walk visits cells in order of `t` and
  never skips a face-adjacent step; carving or splitting keeps total cells and mass; an edit applied in two
  sector orders gives the same cells.
- Test failure paths: an export called with a bad length, a zero count, a NaN; the expected answer is an error
  code, not a trap.

## Clippy

- Groups: `correctness` is "the only lint group in Clippy whose lints are deny-by-default" ("your code is
  outright wrong or useless"); `suspicious` is code "that is really sus"; `style`, `complexity` and `perf` warn
  by default; `pedantic` has false positives "sometimes … intentional"; `restriction` should be cherry-picked,
  not enabled whole.
- Cargo's `[lints]` table sets levels per package (`[lints.clippy]`, `[lints.rust]`).
- **A start for `engine/core`**, to be tried and trimmed against the warnings it produces: the default groups,
  plus `cast_possible_truncation` and `cast_sign_loss` as a one-time sweep ("You can activate this lint as a
  one-time check to see where numeric wrapping can arise") rather than a permanent gate, and
  `indexing_slicing`/`unwrap_used` only in the FFI modules, where a panic is a trap. `float_cmp` belongs to
  `simulation-numerics`' review. Running Clippy is a build: do it on a machine with no soaks running.
