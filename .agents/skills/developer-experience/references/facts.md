# Our loop today: facts, read from the code on 2026-12-01

Checked against `main` at `f6c6b401`. The code wins over this page; when they differ, fix the page.

## Two commands called `npm run check`

| Where you run it | What it runs | What it covers |
|---|---|---|
| Repository root | `node scripts/check.ts` (root `package.json`) | The list in `scripts/checks.ts`: the docs gate (`skills`, `docs`, `docs-mentions`, `docs-coverage`, `docs-site`), then checks of `home/`, `host/` and `street/`, which AGENTS.md lists as paused |
| `engine/` | `node test/all.mjs` (`engine/package.json`) | `cargo test --release` in `engine/core`, `tsc --noEmit`, then about 150 check scripts (about 100 open the real page in Chrome, the rest are Node only): the active stack |

- `node scripts/check.ts --list` on this date: 65 checks, 18 eligible for CI, 45 local-only, 2 skipped
  (`host-regressions` flaky under load; `themes` fails on main).
- AGENTS.md's `npm run check -- --ci --webgl` names the root runner. For an engine change, the
  checks that cover it are `npm --prefix engine run check -- --changed`, then the full engine suite once.
- The root runner keeps each check's whole log in `.check/<name>.log` and prints the last 15 lines of each failure.
  It exits non-zero when a check named with `--only` was skipped, or when nothing ran: "A check asked for by
  name and skipped, or a run in which nothing ran, is not a pass."
- `scripts/checks.ts` records, per check, why it is `local` or `skip`, with the measurement behind it (for example
  `host-villager`: "a network reset, then one of 341 cases, on #282 and #283"). That is the flake register for the
  root runner.

## The engine's runner

- `engine/test/all.mjs`: one command, about 186 checks. `--changed` runs only the checks that cover what the branch
  changed against `origin/main`, uncommitted files included; `--changed --list` says which and why without running
  them. `--no-draw` selects only non-drawing checks; `--no-draw --ci` drops `core`/`types` (separate CI jobs), Playwright
  DOM checks, `judged` (`uv`), and multi-minute checks (`drivable`, `rulewrite`) for GPU-free Node CI. When `core`
  (`cargo test --release`) fails solely on wall-clock timing assertions in `--lib`, the runner reruns only those failed
  timing tests once alone with `--test-threads=1` (pinned to P-cores on Linux hybrid CPUs), runs `--test '*'` and `--doc`,
  and reports `core` in the flake summary; any non-timing or logic failure stays red immediately. The mapping is `RULES`
  in `engine/test/changed.mjs`; "a file no rule matches runs everything".
- Paths under `.agents/`, `.claude/`, `docs/` and Markdown files map to no engine check (`RULES`' first entry,
  `'words'`). Paths outside `engine/` map to none either.
- Checks that draw share one GPU through a lease (`turn` and `quiet` in `engine/test/kit.mjs`, `ENGINE_TURNS`,
  default 2). `engine/README.md` documents the lease and says the times page checks print "are not for quoting":
  measure with `test/bench.mjs` or `test/paired.mjs`.
- `npm run sf` (`test/sf-suite.mjs`) is the San Francisco realm's suite; `npm run lobby` the lobby's.

## CI (`.github/workflows/check.yml`)

| Job | Runs |
|---|---|
| `changes` | Path filter on `pull_request` (`git diff --name-only HEAD^1 HEAD` with `fetch-depth: 2`); `push` to `main` sets all outputs to `true` |
| `check` | Required check (always runs). On `push` to `main` or PRs touching `home/`/`host/`, runs `npm ci` in `home` and `host` then `npm run check -- --ci --webgl --timeout 240`; otherwise runs only the active root gates (`--profile=fast`, plus `docs-site` when `guide/` changes). Always refuses new JavaScript files (`scripts/typescript/js-count.ts`), converted files whose code changed, and more `any` in shipped TypeScript (`same-code.ts`) |
| `deploy`, `site` | `npm test` in each (path-filtered on PRs to their own and imported files; always runs on `push` to `main`) |
| `engine-core-build` | Compiles `engine/core`'s lib test binary once (`cargo test --locked --lib --no-run`) with Cargo target caching (restored on PRs, saved on `main`), runs `scripts/core-tests.test.mjs` and `engine/core/brotli` tests, and uploads the binary artifact (path-filtered on PRs, skipped when `engine-core-passed` matches) |
| `engine-core (1/12)`…`(12/12)` | Downloads the pre-built binary and runs `node scripts/core-tests.ts --bin ... --shard i/12`: every lib test as is and under `PROBE_SHIFT=37,-23`, each pair in one shard, `CORE_TIMING_TESTS` alone, one at a time |
| `engine-core-clippy` | Runs `cargo clippy --locked --all-targets -- -D warnings` and `--no-default-features --lib -- -D warnings` with cached target artifacts (path-filtered on PRs, skipped when `engine-core-passed` matches) |
| `shared-city` | Who can hurt whom in a shared city, without a page: `passive`, `shared-valet`, `valet-hill`, `player-hits`, `driver-hits`, `knocked-out`, `car-ways-in` and the others named there (path-filtered on PRs) |
| `streets` | Driving crash/tyre feedback, traffic, walkers and shop goods in plain node: `drive-feedback`, the `traffic-*`, `street-*` and `ped-*` checks named there, `crowd-wiring`, `neighborhood`, `prop-breakage` and others (path-filtered on PRs) |
| `characters` | How the player's body and the street's people move, in plain node: `character-street`, `weapon-clearance`, `character-turns` (path-filtered on PRs) |
| `engine-types` | `node core/gen-abi.ts --check`, every TypeScript config (`scripts/typescript/check.ts`), `test/runners.test.mjs` and `test/shader-isa-parse.mjs` (the Intel shader-statistics reader, on real driver lines; its capture, `shader-isa`, needs an Intel GPU and is `ciSkip`) in `engine` |

Besides these and the few of `landmark-baker`, no script of `engine/test/all.mjs` runs in CI, nor `npm run sf` or `npm run lobby`. `master.yml` runs `cargo fmt --check`, clippy with `-D warnings`
and tests for `master/`.

## The docs gate

- `guide/bindings.json` maps each page (READMEs, skills, guide pages; 109 on this date) to the source it describes,
  by selector: dotted JSON paths, `lines:<regex>`, `types`, `options`, `checks` or `file`.
- `guide/stamps.json` records the hashes at the last verification. `node scripts/docs.ts verify <page> [<page> ...]` writes one per page.
  A page is stale when a hash differs.
- `node scripts/doc-coverage.ts` fails a branch that changes a component's source with no page of that component
  changed or re-verified, unless a `Docs-unchanged:` line says why.
- Without `engine/node_modules`, `node scripts/docs.ts` prints (from `scripts/doc-options.ts`) "Install the docs parser with node scripts/worktree-link.ts"
  and stops.
- `node scripts/skills.ts check` verifies every `SKILL.md`'s frontmatter and the `.claude/skills/` links (38 skills,
  28 ms). `node scripts/skills.ts for <path>` lists skills whose bound files cover a path: the same path, under it,
  or in the same directory.

## Local tools

| Command | What it starts |
|---|---|
| `npm run dev` (root) | `npm --prefix engine run dev`: `serve.ts --studio`, the page server with the Studio Bridge and the Game-Use MCP |
| `npm --prefix engine run studio` | `studio/bridge.ts` alone |
| `npm run audio` (root) | The audio workbench and its MCP |

- `.mcp.json` registers two MCP servers: `voxelwright-game` (`engine/studio/mcp.ts`, 19 `game_*` tools on this date)
  and `voxelwright-audio`. `game-studio` is the skill for the tools.

## What creators and agents write against

- **Rules** (`engine/rules/`, `engine/world.ts`): a rule is text, run in QuickJS in a thread of its own
  (`rules/box.ts`: 32 MB memory, a call stopped after about 10 ms of interpreter steps). It answers events with
  `on(event, (world, e) => ...)`: 19 in the guide on this date (`start`, `said`, `spoke`, `tick`, `landed`, `crossed`,
  `broke`, `arrived`, `ride`, `struck`, `held`, `thrown`, `put`, `act`, `pick`, `near`, `thought`, `read`,
  `refused`). It asks for things with `world.<name>(...)`, most taking an object, some an id or kind first
  (`world.actor(id, {...})`). The world checks
  every field (`obey` in `world.ts`); a rejected request sets the rule's `error` through `wrong(...)`, shown under
  `error` in `GET /world/rules` with the last 8 errors (`serve.ts`'s guide text).
- The guide a model writes rules from is the `RULES` part of the world's guide in `engine/serve.ts`, filtered by
  `guideFor` in `engine/make/rules.ts`.
- **Plugins** (`engine/plugins.ts`, `engine/plugins/<name>/`): `world.ts` (one file, `export default (world) =>
  ({does, dropped, state, close, recored})`), optional `page.ts`, `guide.txt` (lines a model is shown) and
  `check.ts`. A plugin that fails to load keeps the previous version and says why under `GET /plugins`.
  `plugins.ts` rejects a `guide.txt` with a blank line, a capitals heading or a line starting `POST`/`GET`, with a
  message that says why it matters ("a model writing rules would not be shown it").
- **The kit** (`engine/kit`, Voxelmorphism): API and parts in `guide/kit.md`; the rule book `engine/kit/SPEC.md`;
  gates in `engine/kit/HILL.md`.

## Error messages already in the code worth copying

`world.ts` rule errors name the wrong value, the right form and where to look:

- `aim: nobody called "<name>" has a body here (world.people says who has)`
- `where to go is to: [x, z] (or [x, y, z] for one that flies), or null to stop`
- `the world's rules hold <N> residents already: let one go first`

`scripts/check.ts`: `names go after --only: npm run check -- --only kernel notebook`.
`scripts/doc-options.ts`: `Install the docs parser with node scripts/worktree-link.ts`.
