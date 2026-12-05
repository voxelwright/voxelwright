# Contributing to Voxelwright

Start by walking the city with `./world` (see the [README](README.md)), then read the [project map](guide/project.md) and the README of the part you will change. Agents also read [AGENTS.md](AGENTS.md), and [DESIGN.md](DESIGN.md) before UI work.

## Branches and commits

Track work in a GitHub issue. Use a branch named `feature/<issue>-<name>` and commit subjects of the form `[#<issue>] <change>`.

Pull requests that touch `engine/`, `site/`, `deploy/` or `master/` require a `## Release notes` section. Describe the change for players or visitors in plain English. Write `none` for internal-only changes.

## Verify the change

Run the changed flow by hand, then use `npm run verify` from the repository root. It runs the root gate and the checks for the components touched since the merge base with local `origin/main`. It includes staged, unstaged and untracked changes, and considers both paths of a rename. Use `npm run verify -- --list` to preview the commands. Verification stops at the first failure. Include the commands and result lines in the pull request.

Install the root gate's dependencies with `npm ci --prefix home` and `npm ci --prefix host`. For engine checks, follow the [engine setup](engine/README.md), including `npx playwright install chromium` in `engine/` on Linux and `uv` for model checks. See [repository checks](guide/checks.md) and the component READMEs for focused checks.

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
