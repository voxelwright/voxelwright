# Contributing to Voxelwright

Start by walking the city with `./world` (see the [README](README.md)), then read the [project map](guide/project.md) and the README of the part you will change. Agents also read [AGENTS.md](AGENTS.md), and [DESIGN.md](DESIGN.md) before UI work.

## Branches and commits

Track work in a GitHub issue. Use a branch named `feature/<issue>-<name>` and commit subjects of the form `[#<issue>] <change>`. Run the flow you changed by hand, then its tests, then the root gate with current main merged into the branch. Add an optional `## Release notes` section to the pull request body when you want custom player- or reader-facing wording in the GitHub Release created on deploy.

## Test the part you changed

Each part has its own tests. The root runner does not run them.

Run each command from the repository root. Skip the engine install steps below if you linked packages. Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.mjs` from the repository root.

| Part | Command | What it runs |
| --- | --- | --- |
| Engine | `cd engine && npm ci && npm run core && npm run check` | The core's `cargo test`, `tsc`, then the page checks in the installed Chrome. On Linux run `npx playwright install chromium` once in `engine/`, and install `uv` for `test/judged.mjs` and `make/drawn.mjs`. `npm --prefix engine run check -- --changed` runs only the checks that cover the branch. |
| SF realm | `cd engine && npm run sf` | Builds the realm from the pinned release, then checks its look, controls and loader. Needs the city data under `~/.village`: run `node services/deploy/data.mjs fetch` once. |
| Lobbies | `cd engine && npm run lobby` | Every check of joining someone else's server, on ports of its own. Needs the same city data. |
| City bake | `~/.village/engine/bay/venv/bin/python -m unittest discover -s engine/bay -p 'test_*.py'` | The `test_*.py` files, with the Bay venv's Python, which has shapely and the other bake libraries. |
| Kit | `cd engine && node test/hardware-craft.mjs` | Checks hardware-craft presets, DOM, stylesheet, and switch-sound synthesis; live UI Kit preview is served in Studio at `/studio/ui-kit`. |
| Master | `cd services/master && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test` | Formatting, lints and tests. `node services/master/test/e2e.mjs` runs real WebRTC joins against the release build (`cargo build --release`) after `npm ci --prefix engine`. |
| Site | `cd services/site && npm ci && npm run check` | Builds the site, checks the output and runs the tests. |
| Deploy | `cd services/deploy && npm ci && npm test` | The assembly, notice, ship, release and Worker tests. |
| Docs | `node scripts/docs.mjs` | Every page against its sources, and every path, link, command and flag it mentions. |

## The root gate

```sh
npm ci --prefix engine --ignore-scripts  # unlinked checkout only
npm run check -- --ci --webgl --timeout 240
```

Run it from the repository root and put its result line in the pull request.

- **What it runs.** The checks in `scripts/checks.mjs` that are not marked local-only: the skills check (`skills`), the four documentation checks (`docs`, `docs-mentions`, `docs-coverage`, `docs-site`), the machine-hygiene, architecture/pipeline lint, Antigravity MCP and trailer-rig tests (`hygiene`, `arch-lint`, `pipeline-registry-lint`, `antigravity-mcp`, `trailer-rig`), and the TypeScript checks (`typescript`, `js-count`, `same-code`, `typescript-tools`). Built-SF geometry checks (`sf-carriageway`, `sf-streets`, `sf-steps`, `sf-mission-bay`, `sf-spots`) are local-only and run without `--ci`. Run `npm run check -- --only sf-highway-grades` separately with a tagged city rebake and the offline core. `npm run check -- --list` shows which is which.
- **What it does not run.** None of the engine's, the kit's, the master's, the site's or the deploy's own tests. Run those for the part you changed.
- **What GitHub runs.** On pull requests and pushes to main (`check.yml`): the same gate, the deploy and site tests, the core's `cargo test` on Rust 1.96 and every TypeScript config (`scripts/typescript/check.ts`), with no GPU, no city data and no Playwright browser. The master's format, lint and tests on pull requests and pushes that touch `services/master/` (`master.yml`). The site and deploy tests again before each deploy from main (`deploy.yml`), which caches the core's wasm, the egg media and the data bundle and runs its build tracks in parallel.

See [repository checks](guide/checks.md).

## Documentation

Change a page in the same pull request as the source it describes. The `docs` check fails a page whose bound source changed, and `docs-coverage` fails a branch that changes a part's source without touching any of that part's pages. If you read the pages and nothing in them is now wrong, say so in a commit message or the pull request body:

```text
Docs-unchanged: the retry delay is internal and no page describes it
```

See [Keeping a page current](guide/documentation.md).

## Agreement

Outside contributions require an accepted [individual contributor agreement](CLA.md) and Pavlo Zahynailo's approval. Accept it once, electronically, by putting this line with your full legal name in the description of your first pull request:

```text
CLA-signed: <your full legal name>
```

AI-written contributions are welcome. The human submitting the work accepts the agreement and must have the rights it grants. The owner's agents may merge their own changes once the required checks pass (reviews are a tool, not a gate; see [AGENTS.md](AGENTS.md)).
