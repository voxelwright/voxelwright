---
name: code-craft
description: "Rust/Wasm panic-free types and strict TypeScript craft in Voxelwright. Load before writing or reviewing engine/core, engine/page, or rules."
---

# Code craft in Rust and TypeScript

Engineering judgment for code durability across `engine/core`, `engine/page`, and `engine/rules`. Related skills own speed (`performance`), Wasm build/views (`rust-wasm-core`), stepping/floats (`simulation-numerics`), Node TS stripping (`raw-webgpu`), and vectors/quaternions (`game-math`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/rust.md](references/rust.md): panics/traps, casts/overflow, ownership shapes, `unsafe` proofs, modules, tests, Clippy.
- [references/typescript.md](references/typescript.md): strict flags, discriminated unions, structural traps, casts, async errors, type stripping.
- [references/edges.md](references/edges.md): the JS <-> Wasm edge and worker messages end to end.

## Ground truth

- **Rust core (`engine/core`):** Edition 2024, `crate-type = ["cdylib", "rlib"]`, zero external dependencies. `[profile.release]` uses `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true` (release overflow checks are off). Local `build.mjs` defaults to `[profile.fast-wasm]` (`opt-level = 2`, no LTO, 16 codegen units, incremental). `engine/core/src/bodies/living/` is split by archetype (`mod.rs`, `vehicle.rs`, `walker.rs`, `flyer.rs`, `surface.rs`); `BayState` (`bay/state.rs`) owns pack state with atomic `clear()`/`reset()`; shared 3D math and hashers live in `math.rs` and `hash.rs`.
- **Rust checks & Clippy:** `engine/core/Cargo.toml` defines `[lints.rust]` (`unsafe_op_in_unsafe_fn = "warn"`) and `[lints.clippy]` (`correctness = "deny"`, `suspicious`/`perf`/`complexity`/`style = "warn"` with targeted numeric allows). CI runs `cargo clippy --locked --all-targets -- -D warnings` and `--no-default-features --lib -- -D warnings` (`engine-core-clippy`), unit + `PROBE_SHIFT` tests (`scripts/core-tests.mjs`), `node core/gen-abi.mjs --check`, and `scripts/typescript/check.ts` (`engine-types`). Note `engine/test/all.mjs` runs `cargo test --release` (overflow checks off).
- **Wasm ABI (`engine/core/src/ffi/`):** `#[unsafe(no_mangle)] pub extern "C" fn` exports live in per-subsystem `ffi/*.rs` modules (plus focused modules like `melee_ffi.rs`, `water_ffi.rs`, `car_normals.rs`, `abi_check.rs`). `engine/core/gen-abi.mjs` generates the single `engine/page/core-abi.d.ts` contract (verified by `engine/test/ffi-abi.mjs`) — never hand-maintain duplicate `Core` interfaces. Regenerate `core-abi.d.ts` whenever an export signature changes. `engine/core/src/car_normals.rs` (`offline-tools` only) is the reference pattern for a checked host-buffer transfer; `engine/core/car-fair` has its own `cargo test --locked`.
- **Page & workers (`engine/page`):** Served directly through Node `stripTypeScriptTypes` (`engine/serve.mjs`). `engine/tsconfig.json` enables `strict`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `allowJs`, `skipLibCheck` (not `noUncheckedIndexedAccess` or `checkJs` — `.mjs` files like `engine/world.mjs` and `engine/rules/*.mjs` are **not** type-checked by `tsc`). It has browser globals only. Node code belongs to `tsconfig.node.json`, scripts that drive a page to `tsconfig.page-scripts.json`, the site and kit to `tsconfig.browser.json`, tests to `tsconfig.tests.json` (their parameters may go untyped; nothing else is looser). New files are TypeScript: `scripts/typescript/js-count.ts` fails on an added `.mjs` or `.js`.
- **Worker messages & recovery:** `engine/page/worker-messages.ts` defines the mover's discriminated `Ask` union; `actionOf` normalizes payloads and `engine/page/mover.ts` exhaustively dispatches with `satisfies never` (update both when adding a primary). Workers catch core traps and post `{ failed }`; `world.ts` (`hire`) and `games/voxels-world/places/sf/main/physics-bridge.ts` (`loseMover`, `worker-recovery.ts` `rehireDelay`) replace dead workers with exponential backoff (0, 1, 2, 4… 30 s). `engine/world.mjs` is fail-stop.

## Rules

### Both languages

1. **One owner for each fact.** Write every unit, convention, ABI layout, and hash once and import it (`core-abi.d.ts`, `abi_check.rs`, `math.rs`, `hash.rs`). Avoid copy-pasting helpers or constants across files unless a test pins both copies identically.
2. **Name state for what was verified, not hoped.** `done`, `ok`, `ready`, and `verified` mean the check actually ran and passed. Never set a ready flag before an async load settles or conflate "not asked" with "failed".
3. **Never silently turn a failure into a success.** Report failures, retry with reconciliation, or drop intentionally with an explicit comment (e.g. best-effort cosmetic sound). Flag bare `catch {}`, `.catch(() => {})`, `Err(_) => {}`, and `unwrap_or_default()` hiding real failure behind a valid-looking empty result.

### Rust

4. **A Wasm panic kills the instance permanently.** With `panic = "abort"`, any panic traps (`WebAssembly.RuntimeError`) without unwinding — leaving `INSTANCE`'s `RefCell` permanently borrowed so every subsequent call panics. Validate all host inputs at `extern "C"` boundaries and return error codes instead of `unwrap()` or unchecked indexing; hosts must discard and recreate a trapped instance (see [references/edges.md](references/edges.md)).
5. **`as` casts silently narrow/saturate and release integer math wraps.** Float-to-int `as` turns `NaN` into `0`; integer narrowing drops high bits; release overflow wraps silently. Use `try_from`, explicit clamps, or `checked_*`/`wrapping_*` (using `wrapping_*` explicitly in hashes/codecs) on coordinates, counts, sizes, and IDs.
6. **Make illegal states unrepresentable.** Use enums with data and domain newtypes instead of sentinel numbers (`-1`, `u32::MAX`, `0`) or multi-boolean combinations; avoid catch-all `_ =>` arms on internal enums. Convert raw FFI numbers to typed enums at the top of the export.
7. **Borrow narrowly; pass IDs across structures.** Take `&mut` to the specific subsystem field (split borrows), not `&mut Instance`. Use stable IDs or indices across bodies/joints/contacts, and never store raw `Vec` indices into a vector that uses `swap_remove`.
8. **Every `unsafe` block carries a `// SAFETY:` proof.** Document the exact soundness invariant and verify the surrounding code maintains it (no slice pointers held across reallocations; unique `#[unsafe(no_mangle)]` names across the crate).
9. **Keep visibility tight.** Default to private or `pub(crate)` so invariants cannot be bypassed by callers; split modules along responsibility boundaries rather than arbitrary line counts.
10. **Test invariants, failure paths, and seeded property loops.** Because `engine/core` has zero dependencies, write seeded loops over `hash.rs` inputs (printing the seed on failure) for round-trip codecs, ray invariants, and mass conservation, and test exports against invalid host arguments.
11. **Keep Clippy clean under `[lints]`.** Honor `engine/core/Cargo.toml`'s `[lints]` table and keep both default and `--no-default-features` targets `-D warnings` clean without spraying blanket `#[allow(...)]` attributes.

### TypeScript

12. **Discriminated unions, not bags of optionals.** Model variant messages/states with literal tags and end switches in an exhaustive `never` check (`action satisfies never`). Reserve optional-field bags for true independent options.
13. **Casts are unchecked claims.** Treat external data (worker messages, JSON, `fetch`, Wasm linear memory, `localStorage`) as `unknown` and validate it at the boundary instead of asserting `as T`, `as unknown as`, `as never`, or `!`.
14. **Every promise is awaited, returned, or handled.** Unhandled rejections log anomalies in the browser (`recorder.ts`) and crash Node (`world.mjs`). Flag fire-and-forget `void f()` calls (unless `f` catches internally), swallowed `.catch(() => {})`, and `async` callbacks passed to sync hooks (`forEach`, `setInterval`).
15. **Remember what `tsc` skips.** Node's type stripper performs zero type checking, and `.mjs` files (`world.mjs`, `rules/*.mjs`, scripts) are unchecked by `tsc`. Prefer `.ts` for complex shared logic and validate `.mjs` boundaries with tests.

## Review rubric

Read the whole changed flow before judging individual lines, then audit:
1. **Edges:** host inputs, Wasm validation, trap/worker-rehire behavior, and `core-abi.d.ts` parity (Rules 3, 4, [references/edges.md](references/edges.md)).
2. **Conversions:** every `as` cast on coordinates, sizes, counts, or IDs, and release-mode integer overflow (Rule 5).
3. **States:** verified-vs-hoped flags, sentinels vs enums, optional bags vs discriminated unions (Rules 2, 6, 12).
4. **Failure paths:** every `catch`, `.catch`, `Err(_)`, `unwrap_or*`, and unawaited promise (Rules 3, 14).
5. **Owners & escapes:** duplicated facts/constants, unsafe casts standing in for runtime checks, `unsafe` without `// SAFETY:`, and unchecked `.mjs` logic (Rules 1, 8, 13, 15).

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, quoted evidence, user/builder impact, smallest fix, and confidence.
