<img width="288" height="436" alt="Warning! building in public. Proceed with caution. Things break and change fast." src="https://github.com/user-attachments/assets/a4698c07-0fe4-45a4-8774-d090fd18a135" />


# Voxelwright

Voxelwright is one systemic, multiplayer world that people make by talking, and the stack that builds it: its own engine (10 cm cells drawn with raw WebGPU, its core in Rust), UI kit (Voxelmorphism), fonts, sound, servers and site generator. Today the world is San Francisco, live at [voxels.world](https://voxels.world). Pavlo Zahynailo builds it with AI agents.

![San Francisco in voxels, seen from Ina Coolbrith Park](services/site/static/landing/ina.webp)

*The first view: San Francisco in voxels from Ina Coolbrith Park, rebuilt from Frank Schulenburg's photograph ([CC BY-SA 4.0](CREDITS.md#ina-coolbrith-park-landing)).*

## Walk the city

Install Node.js 25 or newer and stable Rust, then add the Wasm target once with `rustup target add wasm32-unknown-unknown`. From the repository root on macOS or Linux:

```sh
./world
```

It builds the core, downloads and verifies the pinned city data, builds the realm and serves it. Open the printed address in a WebGPU browser such as Chrome: the map opens over downtown and drops you onto a street in North Beach. The [quickstart](guide/quickstart.md) covers mirrors, the Dev Container and what to try first.

## What works today

- Walk, fly and drive through 155 one-kilometre squares of San Francisco, on a desk or a phone.
- A sky that follows the city's real hour and weather.
- Make new things by typing a wish, with your own AI provider key, under **Your AI…** in the realm settings.
- Host a shared world on your own machine that others join through a master server.

## Where things are

| Folder | What it is |
| --- | --- |
| [engine/](engine/README.md) | Layer 1 — the reusable Voxelwright engine: Rust core (`engine/core`), WebGPU renderer (`engine/render`, `engine/page`), `createEngine`/`PlaceManifest` runtime (`engine/runtime`), standalone bundler (`engine/build`), Studio (`engine/studio`), and shader compiler (`engine/shader`). |
| `kits/` | Layer 2 — opt-in reusable kits: `vehicles`, `characters`, `combat`, `open-world`, and `geo-bake`. |
| `games/` | Layer 3 — `games/voxels-world/` (place-agnostic runtime, fleet catalog, biomes, and `games/voxels-world/places/sf/`) and `games/sandbox/` (standalone decoupling canary). |
| [engine/kit/](engine/kit/README.md) | Voxelmorphism, the UI kit the realm and the site share. |
| [services/master/](services/master/README.md) | The master server, which lists player-hosted lobbies and passes one WebRTC offer and one answer per join. |
| [services/site/](services/site/README.md) | The site generator for the owner's front page and blog at zahynailo.dev. |
| [services/deploy/](services/deploy/README.md) | The two Cloudflare Workers: the realm at voxels.world and the site at zahynailo.dev. |
| `guide/` | The documentation, published with Mintlify at [voxelwright.mintlify.app](https://voxelwright.mintlify.app/). |
| `.agents/` | Skills for the agents that build the project. [AGENTS.md](AGENTS.md) holds the working rules. |

Read next:

- [Voxelwright in one page](guide/index.md): how the parts connect.
- [The project map](guide/project.md): every part, every guide page and what each name means.
- [How the project is built](guide/building.md): agents, skills, the gate and the documentation check.
- [Contributing](CONTRIBUTING.md): how to test each part.

## Earlier prototypes (removed)

Village, a private home for a family with villagers, reminders and the Elder, came first alongside a shared street prototype. Both have been removed from the repository in favor of `engine/`; [Village](guide/village.md) records what they were and which ideas carried forward.

## Checks

The root check runner covers skills, the documentation, hygiene, architecture lints, TypeScript and, on a machine with a built `engine/dist-sf`, its San Francisco carriageway, street surfaces, Greenwich steps, Mission Bay lots and hotspot geometry (`sf-carriageway`, `sf-streets`, `sf-steps`, `sf-mission-bay`, `sf-spots`). The optional `sf-highway-grades` check needs a tagged city rebake and the offline core. Each active part has its own tests; see [Contributing](CONTRIBUTING.md). Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.mjs` from the repository root. In an unlinked checkout, install dependencies with `npm ci --prefix engine --ignore-scripts`, then run from the repository root:

```sh
npm run check
npm run check -- --only docs docs-coverage
npm run check -- --ci --webgl --timeout 240
```

Run the last command before merging. See the [runner options](guide/check-cli.md) and [check names and prerequisites](guide/checks.md). Logs are written to `.check/`. GitHub runs the check workflow on pull requests and pushes to main.

## Licences

Copyright 2026 Pavlo Zahynailo. Engine, kit, and services code carries the [Mozilla Public License 2.0](LICENSE) (`MPL-2.0`). The Voxels World game — original game code, worlds, authored vehicles, characters, audio, and branding in [games/voxels-world](games/voxels-world/NOTICE) — is all rights reserved. Project documentation and prose carry [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), except for the owner's personal writing in [site/posts](services/site/posts/NOTICE) and [site/writing](services/site/writing/NOTICE), which is all rights reserved. The project's Vox fonts carry the SIL Open Font License 1.1 with reserved names. Third-party works and baked data retain their source terms. See [credits](CREDITS.md), [data licences](DATA-LICENSES.md) and [NOTICE](NOTICE).

Voxelwright and Voxelmorphism are names belonging to Pavlo Zahynailo. Please choose another name for your fork.
