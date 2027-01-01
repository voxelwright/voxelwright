# The player

The engine with no server behind it: one scene, drawn and poked, from plain static files that any host can serve.
No making, no talk, no realm and no shared world. It is meant for a page on someone's site, in an iframe.

```
player/index.html?scene=…   →  player.ts (the eye and the throw)  →  stage.ts (core, march, mover, pieces)
```

`stage.ts` is the shared part: the core (typed via `CoreSubset` from `page/core-abi.d.ts`), the sector makers, the march, the mover (applying both `Edit::Runs` and compact `Edit::Boxes` records), pieces, crumbs and smoke, and the
frame that draws them. Whoever stands on it says where the eye is each frame (`view`), may add to a frame (`each`,
`passes`) and hears what breaks (`broke`).

## Run it

From `engine/`:

```sh
npm run player            # the core, then dist/: the player's page, its modules as .js, the core, the scenes
node player/serve.ts     # a host of plain files on http://127.0.0.1:5760/player/index.html (host.html: two in a page)
node test/player.mjs      # measures it in Chrome and WebKit; pictures in ~/.village/engine/player
```

- **The build** (`build.ts`) strips the types from every module the pages reach, once, with Node's own stripper,
  and writes each `.ts` address as `.js`. Nothing is bundled or minified. `dist/` keeps the engine's layout
  (`player/`, `page/`, `probe/`, `blocks/`, `kit/`), so it can sit under any folder of a site. It also
  carries the kit's renderer, modules, stylesheet and the fonts the stylesheet names. The build copies Valet’s
  vehicle portraits to `dist/page/valet/`, preserving the paths the phone app uses to load each model and paint color.
- **The host** (`serve.ts`) serves plain files as a static host would: the usual types (including character `.chr` packs, `.glb` models, `.vlod` vehicle LOD packs, `.hse` generated buildings, `.webmanifest`, `.pack`, `.mp3`, `.wav`, `.ogg`, and the landing's gzipped `.gz` binaries), an ETag, ten minutes'
  keeping, and none of the page server's headers (no COOP, COEP or CSP). Unless asked to serve plainly, it also sends
  a file's `.br` copy to a browser that takes Brotli and keeps `releases/`, content-hashed asset bundles (`/assets/*`), `loading-*.webp` and hashed kit CSS a year (`immutable`), as the realm's host does.
  A file kept only as its `.br` copy, as in an assembled release (`dist-world`), is served at its own path too: as that
  copy to a browser that takes Brotli, unpacked to any other (and when serving plainly). The copy is sent as stored,
  so a broken one is a 500 only where the host has to unpack it. A path with a `..` in it is a 404. Tests import its `plain()`.

## A scene

A scene (`scene.ts`, read by `sceneOf`) is JSON and data only: nothing in it runs or names another address.

| Field | What it holds |
| --- | --- |
| `village`, `version` | `"scene"` and `1`. |
| `name` | Up to 80 characters, told to the holder. |
| `centre` | What the eye turns about: cells of 10 cm, x east, y up, z south. |
| `eye` | `far`, `yaw`, `pitch`, and optional `nearest` and `farthest`. |
| `edits` | The core's own words for each edit (balls and rows of cells only) and the box it can change. At most 4M words. |

The world under it is the one the core makes from its rules wherever it runs. A scene holds no data from anywhere
else.

## In a page

Put it in an iframe on `player/index.html?scene=<address>`. Query parameters size the world it holds: `?grid=8,8,8`,
`?levels=6`, `?pool=64`, `?workers=4`, and `?scale=0.75` fixes the pixels drawn per pixel shown.

It tells its holder by `postMessage`, `{ village: 'player', type, ... }`:

| `type` | When |
| --- | --- |
| `unsupported` `{ reason }` | No WebGPU: said within a second, and nothing more is downloaded. |
| `loading` `{}` | WebGPU is here and the engine is being fetched: said within that same second. |
| `ready` `{ ms, firstFrame, scene }` | The scene is seen. |
| `error` `{ message }` | Something failed after WebGPU was found. |

A frame that has said nothing after a second never loaded. `player/host.html` is a page that holds two.

**Don't hide the frame while it loads** (`visibility: hidden`, `display: none`): a browser draws no frames there, so
`ready` never comes. Lay the flat picture over it instead. The player needs no cross-origin isolation and runs in a
frame of another origin.

Drag turns the eye, the wheel or a pinch brings it nearer (in a frame, the wheel with Ctrl, so the holder can scroll),
a tap throws a ball of wood, and a hold throws it harder, hard enough to break glass and brick.

The site's Ina Coolbrith Park landing lives in `services/site/static/landing/`
([the site guide](../../guide/site.md#the-landing)), and `landing/ina/` holds its model pipeline.
