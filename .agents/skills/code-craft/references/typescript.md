# TypeScript craft for the page and the servers

Read with [../SKILL.md](../SKILL.md) rules 12 to 15. Quotes are from pages listed in [../sources.md](../sources.md).
How `serve.mjs` strips types for the browser is in `raw-webgpu`; allocation-free hot paths are `performance`.

## What the compiler checks, and what it does not

- `strict` turns on "all of the strict mode family options": `alwaysStrict`, `strictNullChecks`,
  `strictBindCallApply`, `strictBuiltinIteratorReturn`, `strictFunctionTypes`, `strictPropertyInitialization`,
  `noImplicitAny`, `noImplicitThis`, `useUnknownInCatchVariables`. "Future versions of TypeScript may introduce
  additional stricter checking under this flag."
- Not in `strict`, and on in `engine/tsconfig.json`: `noFallthroughCasesInSwitch` (a non-empty case must break,
  return or throw) and `noImplicitOverride` (a renamed base method cannot silently orphan its override).
- `tsc` is TypeScript 7 (the `@typescript/native` package). Its new API lives under `typescript/sync`, so
  `import 'typescript'` in our scripts gets the 6.0 compatibility package, which still has `createSourceFile`.
- Not in `strict`, and off in `engine/tsconfig.json`:
  - `noUncheckedIndexedAccess` "will add undefined to any un-declared field in the type". Without it,
    `arr[i]` is typed as present even past the end; Vanderkam's Effective TypeScript blog gives this as an
    example of unsoundness
    ("The static type of x is inferred as number, but at runtime its value is undefined"). *For us:* turning it on
    across `engine/page` would flag every typed-array read in hot loops, where the index is bounded by the loop;
    the noise would bury the real cases. Prefer it for new modules that index maps and records by keys from
    outside (message ids, JSON), or check those reads by hand.
  - `exactOptionalPropertyTypes`: "colorThemeOverride: undefined is not the same as colorThemeOverride not being
    defined". Matters for messages, where `'x' in ask` and `ask.x !== undefined` disagree.
- Node's stripper: "Node.js will replace TypeScript syntax with whitespace, and no type checking is performed",
  and it "ignores tsconfig.json files". Only erasable syntax runs; enums, runtime namespaces, parameter
  properties and import aliases "will error"; file extensions "are mandatory in import statements"; a type
  imported without `type` is "a value import, which will result in a runtime error". `erasableSyntaxOnly` and
  `verbatimModuleSyntax` in our tsconfig make `tsc` refuse what the stripper would choke on.
- So the type checker sees `.ts` files only when something runs it: CI (`engine-types`) and
  `node scripts/typescript/check.ts` for every config, `engine/test/all.mjs` for the page. A `.ts` file that
  type-errors still runs in the browser; a `.mjs` file is never checked at all, inside `include` or not, because `checkJs` is off.

## Unions and exhaustiveness

- The Handbook: discriminated unions are "good for representing any sort of messaging scheme in JavaScript,
  like when sending messages over the network (client/server communication)". Exhaustiveness: "no type is
  assignable to never", so a `default: const _: never = x` fails to compile when a variant is added and not
  handled.
- **Shape for a worker message:**

  ```ts
  type Ask =
    | { do: 'tick'; dt: number; age: number }
    | { do: 'blast'; at: V3; radius: number; spark: boolean; age: number }
    | { do: 'spawn'; cells: Int32Array; size: V3; low: V3; motor: Float32Array; age: number }
  function handle(ask: Ask) {
    switch (ask.do) {
      case 'tick': return core.bodies_advance(ask.dt)
      case 'blast': return core.bodies_blast(/* … */)
      case 'spawn': return spawn(ask)
      default: { const _: never = ask; throw new Error(`unknown ask`) }
    }
  }
  ```

  Messages that today combine actions (an `edit` that also carries a `tick`) become an explicit `batch` variant.
- **Spot:** an interface where every field is optional and the doc comments say "alone, it gets no answer";
  `if (a.x) … else if (a.y)` dispatch; string literals compared without a union type.

## Structural typing traps

- "Type compatibility in TypeScript is based on structural subtyping", and the system "allows certain operations
  that can't be known at compile-time to be safe" (Handbook).
- Two `[number, number, number]` are the same type whether they are cells or metres, world or local. The FAQ's
  fix when two shapes must not mix: "add a 'brand' member", at the cost of "a type assertion wherever 'branded'
  objects are created". Worth it at the few crossings where units change (page metres ↔ core cells).
- Method parameters stay bivariant even under `strictFunctionTypes`: "the setting only applies to functions
  written in function syntax, not to those in method syntax". A callback typed as a method
  (`onmessage(e: MessageEvent<Answer>): void` inside an interface) accepts handlers for the wrong message type.
  Use property syntax (`onmessage: (e: …) => void`) in interfaces you own.
- Optional and required parameters "are interchangeable" when functions are compared.
- Excess property checks happen only for fresh object literals; an object built in a variable first and then
  passed is not checked for misspelt fields ("Since assigning squareOptions won't undergo excess property checks").

## `any`, `unknown`, casts and `!`

- `any` lets you "access any properties of it … call it like a function, assign it to (or from) a value of any
  type". `unknown` "is safer because it's not legal to do anything with an unknown value".
- "Because type assertions are removed at compile-time, there is no runtime checking associated with a type
  assertion." The same for `!`: "this doesn't change the runtime behavior of your code".
- `as unknown as T` is a double assertion: it converts anything to anything. Each one in `engine/page` (118) is a
  place where a type was claimed, not shown. The common legitimate cases are worker globals
  (`self as unknown as Worker`) and DOM interop; the dangerous ones convert message data, wasm exports or
  parsed JSON.
- Treat everything that arrives from outside as `unknown` and narrow it in one function per message type.

## Errors through `async`

- Node: since v15 `--unhandled-rejections` defaults to `throw`: "If this hook is not set, raise the unhandled
  rejection as an uncaught exception." Browsers fire `unhandledrejection` "to the global scope of a script …
  typically, this is the window, but may also be a Worker", and otherwise only log.
- `Promise.all` "will reject immediately upon any of the input promises rejecting", and that "does not cancel
  the remaining operations"; `Promise.allSettled` waits for all and reports each. Use `allSettled` for
  independent loads (GPU passes in `main.ts` already catch each one to `null`, which is the same idea).
- typescript-eslint's `no-floating-promises`: a floating promise "is one that is created without any code set
  up to handle any errors it might throw", causing "improperly sequenced operations, ignored Promise rejections,
  and more". `no-misused-promises` covers promises passed to `if` or to callbacks that return `void`. We do not
  run ESLint; a reviewer reads for these by hand.
- `void p` marks a promise as deliberately not awaited. It is honest only when `p` handles its own rejection.
  `.catch(() => {})` is the same as deleting the error (SKILL rule 3): log it or report it, and say why the
  failure is harmless.
- A worker's own failures arrive as `error` on the `Worker`; a message that cannot be deserialized fires
  `messageerror` (MDN). Cancel long async work with `AbortController`/`AbortSignal` rather than a boolean that a
  stale callback may not check.

## Module boundaries

- One module owns each message type and each view of the wasm exports, and both sides import it
  ([edges.md](edges.md)). With `verbatimModuleSyntax`, a type-only import must say `import type`.
- Logic shared by the page and `world.mjs` lives in `.ts` that both import (Node runs `.ts` by stripping), not
  in `.mjs` copies that `tsc` never reads.

## Tests

- The engine's tests are `node` scripts in `engine/test/` (about 260 `.mjs` and `.ts` files; `engine/test/all.mjs` runs about 150 of them); many drive a
  real Chrome. Pure logic (conversions, message decoding, angle helpers) is cheaper to test with `node:test`
  directly on the `.ts` module, which Node can import by stripping.
- Test the failure path: a rejected load, a `failed` answer, a malformed message. The expected result is a
  reported failure, never a silent empty success.
