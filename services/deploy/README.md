# deploy

Builds and ships the Cloudflare Workers. `voxelwright` serves the San Francisco realm at voxels.world. `voxelwright-dev` serves staging/dev builds of the realm at dev.voxels.world (`noindex`). `zahynailo` serves the owner's front page and public blog at zahynailo.dev, plus the owner-only Cloudflare Access-gated WYSIWYG blog drafts editor (`/blog/drafts/*`, `/blog/edit/*`, `/blog/api/*`) via `zahynailo-worker.mjs`. The posts live in D1 and R2, so publishing needs no deploy. The CI workflow (`.github/workflows/deploy.yml`) auto-deploys `main` pushes to `dev.voxels.world` (when `vars.DEV_DEPLOY == 'on'`), while production deploys (`production` = `voxels.world` + `zahynailo.dev` + GitHub Release; `site` = `zahynailo.dev` only) run on `workflow_dispatch`. [The deploy guide](../../guide/deploy.md) explains the request routing, the Brotli handling, `/weather`, the data bundle and the CI checks.

**Pushes to main deploy only to `dev.voxels.world` (`voxelwright-dev`); production deploys and GitHub Releases require manual `workflow_dispatch`.** Markdown does not trigger a deploy, and neither does `services/site/posts/`.

## Files

| File | What it holds |
| --- | --- |
| `studio-optics.mjs` | Checks the hardware shader on a WebGPU host by moving an HDR light and reading the rim, contact shadow, wheel selection, unlit fittings and light spill on each side of a key. |
| `studio-render.mjs` | Checks the five local Studio pages on a WebGPU host with the SF data installed. Pass `--shots <directory>` to save the rendered views. |
| `assemble.mjs` | Writes `dist/` for zahynailo.dev and `dist-world/` for the public single-player realm. With `--dev`, writes the staging realm to `dist-world-dev/` and blocks indexing. With `--world-only`, skips `dist/`; with `--site-only`, skips `dist-world/` and reads only `engine/dist-sf/landing/` from the realm build (any build writing `dist/` fails if the landing page is missing). Both realm builds carry the browser fallback, launch artwork, PWA shell, cache headers and CSP. Each realm build writes `/build.json` (the live commit, release pin, and the builds/releases still served) and `releases/<pin>/carry.json`. `--carry-from <origin>` (the deploy workflow and `ship.mjs`) or `--carry <folder>` keeps earlier builds' `/assets/*` chunks and the previous live release's `/releases/<pin>/*` tree for a day so open pages keep loading them (#1732, #2264). |
| `carry.mjs` | Chooses which earlier builds' chunks (24 h after first replaced, up to 4,000 distinct files, clamped to remaining headroom) and earlier releases' `/releases/<pin>/*` trees (24 h after first replaced, up to 9,000 files and bounded by remaining headroom under the 20,000-file Workers Free limit) to keep. It fetches them from the live origin with `redirect: 'manual'` under a 10-minute deadline (`CARRY_TIMEOUT_MS`), rejects conflicting path prefixes or non-regular entries, and keeps a file only when its SHA-256 matches its build or `releases/<pin>/carry.json` index. It owns the `/build.json` schema (version 2) and never prints header values. |
| `landing.mjs` | zahynailo.dev's `/` (#708, #2288): puts the realm build's `landing/` files beside the site's, names the live view's `view-<hash>.json` on the front page's `<html data-view>`, lists the files and their `_headers`, and does the same for the site's dev server. |
| `manifest.webmanifest`, `sw.js`, `icons/`, `make-icons.mjs` | The PWA manifest (`fullscreen` / `standalone`, shortcuts, `focus-existing` launch handler), Voxelmorphism PNG icons (`192`, `512`, `maskable`, `apple-touch-icon`) and service worker (shell precache, bounded LRU `/releases/*` tile cache with old-release pruning on `/current.json`, verified-tile tagging via `MARK_VERIFIED`/`X-VW-Verified` and corrupt-entry eviction via `EVICT_RELEASE_ASSET`, `/bay/*` stale-while-revalidate and offline `/weather` fallback). |
| `world-launch.mjs` | Starts the public realm after the browser check and provides recovery instructions when the game cannot open. |
| `worker.mjs`, `world-worker.mjs`, `zahynailo-worker.mjs`, `access.mjs`, `feedback-store.mjs`, `jev-classifier.mjs`, `encoding.mjs`, `hotspots.mjs` | The `voxelwright` Worker's code and triage CLI, plus `zahynailo-worker.mjs` for owner-only blog drafts & one-click publishing on `https://zahynailo.dev/blog/drafts/` and `/blog/edit/<slug>/` (Cloudflare Access JWT verified) and the public blog, both from the post store below: `/weather`, `/api/feedback` (`POST` multipart + gzip trace -> D1 metadata/context keeping priority `critical`/`high` anomalies and `previousCrash` ahead of medium repeats under the 12-item cap + optional R2 blobs returning `202`, async Jev JSON classification via `@cf/ibm-granite/granite-4.0-h-micro` keyed by `(city_id, grid_cell)`, and owner-only Access-verified HMAC-signed urgent triage webhooks debounced in D1 via `feedback_triage_webhook`), `GET /api/feedback/capabilities` (owner-only capability check for the F8 **Address now** toggle), Access-gated `GET`/`PATCH` `/api/admin/hotspots`, `hotspots.mjs` CLI (`--target prod|dev`) to promote clusters into deduplicated GitHub Issues and mark them resolved per release, each release (`.bay`, `.far`, `.pack`, JSON) and bay file sent as its stored `.br` copy, and the security headers and CSP both the Worker and `_headers` use. |
| `logo-world.png`, `og-world.png` | The Vox Zakon wordmark and rainy-night Columbus Ave share card, published at `/logo.png` and `/og.png` (referenced with a `?v=<hash>` content-hash query string in `og:image` and `twitter:image`). Regenerate these and the icon variants with `node services/deploy/make-icons.mjs` using ImageMagick with FreeType. |
| `zahynailo-entry.mjs`, `blog-store.mjs`, `blog-pages.mjs` | The post store (D1 and R2): `blog-store.mjs` holds the tables and every write, and `blog-pages.mjs` draws and caches the public pages with the site's own generator, which the entry hands to the Worker. See [the guide](../../guide/deploy.md#the-blog-drafts-and-publishing-without-a-deploy). |
| `blog-backup.mjs` | Copies published posts' Markdown to the `blog-backup` branch after a publish and hourly. Never drafts: the repository is public. |
| `blog-db.mjs`, `blog-import.mjs` | Names the store's database and bucket, and stops a deploy of zahynailo.dev while there is no database; brings `services/site/posts/` into the store once. See [Moving the posts to the store](../../guide/deploy.md#moving-the-posts-to-the-store). |
| `cloudflare.config.ts`, `wrangler.config.ts` | Worker targets. `--mode world` is `voxelwright` (`voxels.world`, binding `FEEDBACK_DB` (`voxelwright-feedback`) and `AI`, while gating `FEEDBACK_R2` behind `FEEDBACK_R2=on` or `FEEDBACK_STORAGE=on`); `--mode world-dev` is `voxelwright-dev` (`dev.voxels.world`, `dist-world-dev`, binding `FEEDBACK_DB` to its own `voxelwright-feedback-dev` (`DEV_FEEDBACK_DB_ID` / `DEV_FEEDBACK_DB_NAME` override it) and `AI`, with R2 only when `FEEDBACK_R2=on` and `DEV_FEEDBACK_R2_NAME` names a dev bucket; the defaults never touch prod's D1 or R2, so keep any override pointed at dev resources); the default is `zahynailo`, with the post store bound as `BLOG_DB` and `BLOG_MEDIA` and an hourly run for the GitHub copies. |
| `data.mjs`, `data.json` | The realm's data bundle and the release that holds it. |
| `buildings.mjs` | Packs, restores and checks a private selection of rebuilt buildings for a rehearsal on one machine, only with `SF_BUILDINGS` set. Its `check` keeps every other city out of a deploy ([guide](../../guide/deploy.md#rebuilt-buildings)). |
| `ship.mjs` | One-command local deploy (`--dev` ships to `dev.voxels.world`). |
| `publish.sh` | CI's deploy, live check and rollback (`dev` for `voxelwright-dev`, `site` for `zahynailo`, or `production` for `voxelwright` + `zahynailo`). Actions only. |
| `migrate.mjs`, `feedback-db.mjs`, `migrations/` | Applies the feedback database's pending migrations with `wrangler d1 migrations apply --remote` before `publish.sh` deploys a world Worker (`--list` shows what is pending); `feedback-db.mjs` names each target's database for the config and the migration. Migrations only add: the old Worker still serves while they run. |
| `release.mjs` | Records a verified deploy as a GitHub Release (`vYYYY.MM.DD.N`) with grouped, meaningful release notes. |
| `*-rule*.json` | Single Redirect rules on the two zones. |
| `studio.mjs` | `https://voxels.world/studio/`. `publish` uploads this commit's Car Podium build (`engine/podium/build.mjs`) as a `studio-<12 hex>` prerelease; `assemble` writes `dist-studio/` (hub, latest showroom, Audio Studio, Finish & Fittings, headers and redirects). |

## Test

```sh
npm ci --prefix services/deploy
npm --prefix services/deploy test
```

## Deploy by hand

From a clean checkout with the pinned data present (see below), with the local `cf` CLI signed in (`cd services/deploy && npx cf accounts list` shows whether it is; `cf` and `wrangler` keep separate logins):

```sh
npm --prefix services/deploy run ship
npm --prefix services/deploy run ship -- --dry-run      # print the steps only
```

It builds the core, the realm, the site and both folders, deploys `voxelwright` then `zahynailo` with `HEAD`'s SHA as the message, and checks what is live. Flags: `--dev` (build and ship only `dev.voxels.world` via `--mode world-dev`), `--world-only`, `--site-only`, `--public` (procedural eggs only), `--skip-build`, `--skip-live`, `--allow-dirty`, `--dry-run`. It does not install packages, run tests or fetch the data bundle.

Or step by step:

```sh
npm ci --prefix services/site && npm ci --prefix services/deploy
npm --prefix engine run core -- --release && node engine/sf/build.mjs
npm --prefix services/site run build && node services/deploy/assemble.mjs
node engine/sound/packs/game-bank.mjs services/deploy/dist-world/page/sound/ai
(cd services/deploy && npx cf deploy --mode world)     # voxels.world from dist-world
(cd services/deploy && npx cf deploy)                  # zahynailo.dev from dist
```

## When the pin or the city's data moves

The release, the street graphs and the kept car live in `~/.village`, not in git. After `engine/sf/pilot/current.json` changes, or the graphs or the car change, on the machine that has `~/.village` and after a local `node engine/sf/build.mjs` (for the release's quality-11 copies):

```sh
node services/deploy/data.mjs pack     # uploads the bundle once; writes services/deploy/data.json
git add services/deploy/data.json engine/sf/pilot/current.json
```

CI fails before it builds the realm, so nothing deploys, if the pin and `services/deploy/data.json` disagree. Don't delete old `sf-data-*` releases: rolling back to an older commit needs its bundle.

## The loader's postcards

The loader (`engine/page/loading.html`) shows six moments staged in the city, each taken wide and upright. When a car, a street, the sky or the light changes, take them again and commit `engine/sf/loaders/`:

```sh
npm --prefix engine run postcards                            # all six
npm --prefix engine run postcards -- --only hill,ladies      # some of them
npm --prefix engine run postcards -- --only hill --peek /tmp/cards   # small takes to look at while staging one; writes no card
```

The command builds the city from your checkout and takes the same shots: the same cars on the same marks, the same cars at the kerb, the same weather, clouds and instant. It prints how much of each card changed and writes `engine/dist-sf-postcards/sheet.png`, with each card before, after and the difference. Look at the sheet before you commit: what differs is what changed in the game. It needs ffmpeg with libwebp and a real GPU, and takes about four minutes on an RTX 4090 with the build. A car that handles differently from the last take needs a few more goes to land on its mark, about 20 seconds each: the command says how far off each go was. Commit `engine/sf/loaders/` whole, `marks.json` with it: it keeps where each drive began.

The recipes are the `CARDS` list in `engine/sf/loading-postcards.mjs`. A card with a `rests` line stays out of the loader until that line is removed. The Golden Gate Bridge rests until the bridge looks better. `sf/build.mjs` writes each picture beside the page under a name of its bytes (`loader-*`).

## The share card

`og-world.png` is a 1200 × 630 PNG composited by `node services/deploy/make-icons.mjs` (ImageMagick with FreeType) from the rainy-night Columbus Ave loader postcard (`engine/sf/loaders/card-columbus-wide.webp`) over a `#0d1928` lower band with `logo-world.png` and `SAN FRANCISCO` in Vox Zakon Text. `assemble.mjs` publishes it at `/og.png` and appends its 8-character SHA-256 prefix as `?v=<hash>` on `og:image` and `twitter:image` so social crawlers bust stale cached thumbnails when the card changes. Regenerate it with `node services/deploy/make-icons.mjs` whenever the launch art changes, and inspect it at full size before committing.

## Private egg media

The realm's and the landing's video eggs read clips from the folder in `VOXELWRIGHT_EGG_MEDIA`: `rick.mp4`, `bad-apple.mp4`, `matrix.m4a` and one `<id>.mp4` per entry in `engine/sf/memes.json`. Its `ads` folder holds the real artwork of the AI billboards (#2475): `<id>.webp` per ad in `games/voxels-world/places/sf/ad-boards/ads.ts`, and `index.json`, the ground colour of each. They are the advertisers' own pictures and logos, so they stay out of this public repository. A build without the folder ships procedural eggs only and sets the ads in type. `ship` uses `~/.village/engine/sf/eggs/media` when it exists (unless `--public` is passed). Easter eggs stay enabled in production: keep `EGG_OVERLAY_TAG` set on the repository and never disable them. The public data bundle never holds the clips or the ads.

CI reads them from a private release. The repository variable `EGG_OVERLAY_TAG` names it (`eggs-overlay-<first 16 hex of the archive's SHA-256>`), `EGG_OVERLAY_REPO` picks the repository (default: this one), and the production secret `EGG_OVERLAY_TOKEN` reads another repository. Leave the tag unset for procedural eggs. When a clip or an ad changes, check the ads with `node games/voxels-world/places/sf/ad-boards/check-pictures.mjs`, then rebuild the archive and upload it:

```sh
work=$(mktemp -d)
python3 - "$work/egg-media.tar" <<'PY'
from pathlib import Path
import sys
import tarfile

media = Path.home() / ".village/engine/sf/eggs/media"
with tarfile.open(sys.argv[1], "w", format=tarfile.USTAR_FORMAT) as archive:
    for clip in sorted([*media.glob("*.mp4"), *media.glob("*.m4a"), *media.glob("ads/*.webp"), media / "ads" / "index.json"]):
        entry = tarfile.TarInfo(clip.relative_to(media).as_posix())  # fixed epoch mtime, owner/group 0 and mode 0644
        with clip.open("rb") as source:
            entry.size = clip.stat().st_size
            archive.addfile(entry, source)
PY
digest=$(shasum -a 256 "$work/egg-media.tar")
tag="eggs-overlay-$(printf '%.16s' "$digest")"
gh release create "$tag" "$work/egg-media.tar" --repo "${PRIVATE_OVERLAY_REPO:?set the private overlay repository}" --title "Egg media overlay (private)" --notes "" --prerelease --latest=false
```

Then set `EGG_OVERLAY_TAG` to the new tag.

## The shared server

`play-server/` is the owner's always-on multiplayer world on the VPS: a password-protected dedicated server, and the master voxels.world finds it through. A production deploy packs the server of its commit and adds it to the GitHub Release tagged `servers` (`server` and `server-publish` in `deploy.yml`); the VPS fetches it from there and follows the site by itself. How that works, how it is installed and how it is looked after is in [its README](play-server/README.md).

## Friends' links and the master

`https://voxels.world/foggy-pelican-trolley` opens the game and joins the server of that [phrase](/master). `assemble.mjs` writes it into `_redirects` as a rewrite to `/` (`phraseRedirects` in `public-routes.mjs`), so it costs no Worker request and no second trip. A path that matches no file never reaches the Worker, because `runWorkerFirst` is a list. Any path at the root with exactly two dashes is taken for such a link, so a file of the site's own with two is listed first, as itself.

`WORLD_MASTER` and `DEV_WORLD_MASTER` in `public-routes.mjs` name the master server each game finds servers through. Null is off: no server list, and a friend's link opens the city. The environment's `WORLD_MASTER` wins over them for one assembly by hand.

## On-demand YouTube skyline transcoder

`services/deploy/yt-egg-server/` holds a zero-dependency Python 3 service (`server.py` + `voxelwright-yt-egg.service`) that prepares single YouTube videos (up to 15 min) on demand via `yt-dlp` + `ffmpeg` into compact CORS-clean H.264/AAC `faststart` MP4s with a 2 GiB LRU disk cache and per-IP rate limiting. Deployed behind Caddy at `https://vps-4ac3c2b9.vps.ovh.us/vw-yt/*`, it lets user-pasted YouTube links on `voxels.world` run through the native `videoPicture()` pipeline (Ambilight, live Skyline Equalizer, and native sky-gap drones + atmospheric fog), with automatic fallback to the YouTube IFrame portal when unavailable or for livestreams/playlists. Test locally with `node services/deploy/yt-egg-server/server.test.mjs`.

## Studio (`https://voxels.world/studio/`)

`node services/deploy/studio.mjs assemble` writes the unified `services/deploy/dist-studio` tree. Install the pinned tools with `npm --prefix services/deploy ci`. Assemble from GitHub releases or pass `--local <folder of unpacked builds>` to use local files.

| Public path | Assembled files |
| --- | --- |
| `/studio/` | VWS-01 Studio Hub. Keys 1–4 open Car Podium, Audio Studio, Finish & Fittings and UI Kit. |
| `/studio/podium/` | Latest published showroom with matching car bakes and engine. The current `/studio/b/<commit>/` serves the showroom directly (HTTP 200). Older bookmarks redirect to it. |
| `/studio/audio/` | Audio Studio including its bundled UI, kit, fallback catalog and previews |
| `/studio/finish/` | FF-03 Finish & Fittings. Preview seven hardware builds on the Signal Desk and save a custom build with **Apply to workspace**. The old `/studio/customize` path redirects here. |
| `/studio/ui-kit` | Hardware UI Kit Workbench with seven finishes and a live WebGPU waterfront under the touch controls. CSS Lite uses the packaged street image. |

Assembly packages the current hardware controls and switch synthesizer for the Hub and Finish & Fittings. Both pages use the kit’s nine-field `vw.hwBuild` record on the game origin. The Hub dial saves brightness immediately. Edits on the Signal Desk stay in preview until applied.

Publish the podium from a machine that has the pinned SF release (`cars` is its folder of car records). The commit must already be on GitHub. Use `--dry-run` to build without uploading.

```sh
node services/deploy/studio.mjs publish --cars "$cars"
```

Publishing requests the `dev` target of the `studio` workflow. It serves the same paths on `dev.voxels.world` with its own Worker. Both targets are manual dispatches gated by `STUDIO_SITE=on`. For production, supply the staged release tag and SHA-256. Merges leave existing Studio and Audio Worker bindings in place.

`node services/deploy/studio-edge.mjs <studio|studio-dev|redirects> --dry-run` runs the same Wrangler build used for a deploy. The script passes the routes to Wrangler because the experimental `cloudflare.config.ts` schema accepts Custom Domains only. The Studio path Workers serve the assembled assets independently of the game release.

### Audio Studio

Visitors can browse music, effects and radio stations, inspect prompts and waveforms, and listen without signing in. The Studio Worker handles `api/*`, `auth/*`, `audio/*` (previews), `staging/*` and `mcp` under `/studio/audio/`. The other Studio paths serve static assets. Audio has its own content security policy.

- **Sign-in and edits**. Access protects `/studio/audio/auth/login`. The Worker verifies the JWT, issues a signed host-only session cookie, and requires the Studio origin on browser writes. Staging, drafts and event streams require owner credentials.
- **Remote MCP**. Send Streamable HTTP requests directly to `https://voxels.world/studio/audio/mcp` with an authorized Access service token or `Authorization: Bearer <AUDIO_MCP_TOKEN>`. Update clients to use this address directly since a cross-origin 301 can drop the POST body or credentials.
- **Origin**. The Worker strips the `/studio/audio` mount when proxying to the VPS. The localhost service and Caddy's `/vw-audio/*` route keep their existing API paths. Set `AUDIO_WORKBENCH_PUBLIC_ORIGIN=https://voxels.world` on the VPS. The edge fallback serves public reads and audio when the VPS is unavailable. See [audio-server/README.md](audio-server/README.md).
- **Local workbench**. `node engine/sound/workbench/server.mjs` still serves the UI at `/` and MCP at `/mcp`. `node services/deploy/assemble-audio.mjs --no-waveforms` assembles just the Studio audio asset subtree into `services/deploy/dist-audio`.

## Redirects

The `voxelwright-redirects` Worker uses nine overlay Routes and has no static assets. `node services/deploy/studio-edge.mjs redirects` activates the `301` redirects with their path and query intact. Run it after the save transfer window and canonical checks.

| Old custom domains | Destination prefix |
| --- | --- |
| `voxelwright.com`, `www.voxelwright.com`, `voxelwright.world`, `www.voxelwright.world` | `https://voxels.world` |
| `studio.voxels.world`, `studio.voxelwright.com`, `studio.voxelwright.world` | `https://voxels.world/studio` |
| `audio.voxelwright.com`, `audio.voxelwright.world` | `https://voxels.world/studio/audio` |

Cloudflare Single Redirects still send `/blog` and its descendants from `voxels.world` and `www.voxels.world` to zahynailo.dev (`world-blog-rule.json`). On zahynailo.dev, the two `zahynailo-realm-rule-*.json` rules forward old realm query links directly to `https://voxels.world/`. See the [owner cutover checklist](../../guide/deploy.md#cloudflare-cutover) for the zone, Access, custom domain and VPS changes.

## Releases

After `publish.sh production` confirms both production Workers are live on `main` (via manual `workflow_dispatch`), `.github/workflows/deploy.yml` runs `node release.mjs` to publish a GitHub Release tagged `vYYYY.MM.DD.N` (UTC date + daily sequence) and marked **Latest**, keeping deploy releases distinct from `sf-data-*` data bundles. Pushes to `main` deploy only `dev.voxels.world` and do not publish GitHub Releases.

To preview or publish a release locally:

```sh
npm --prefix services/deploy run release -- --dry-run
npm --prefix services/deploy run release -- --dry-run --since HEAD~3
npm --prefix services/deploy run release
npm --prefix services/deploy run release -- --update --notes-file notes.md
```

Flags: `--dry-run`, `--update` (refresh an already-published release in place), `--notes-file <path>` (`-` for stdin; prepends curated overview prose), `--sha <ref>`, `--since <ref>`, `--tag <tag>`, `--date <YYYY-MM-DD>`, `--offline` (with `--dry-run`). Notes group realm changes by player-facing topic (`Phone & Safari`, `Rendering, Lighting & Effects`, `Driving, Vehicles & Physics`, `San Francisco, Traffic & Crowds`, `Controls, UI, Creation & Gameplay`, `Audio & Radio`, `Engine Stability & Tooling`), track `closes` vs `refs` issue links accurately, prefer each PR's `## Release notes` prose (`none` treats internal PRs as compact bullets), and otherwise distill readable changes while stripping check logs, test bullets, raw commands, and boilerplate. Re-running without `--update` on an already-released commit is a no-op.

## Roll back

CI builds `voxelwright` and `zahynailo` one at a time (they share one build output folder), checks them side by side, and rolls a Worker back itself when its live check fails after the upload (see [the guide](../../guide/deploy.md#in-ci)). By hand, select the Worker by name, and add a version ID after `rollback` to pick one:

```sh
cd services/deploy
npx wrangler deployments list --name voxelwright
npx wrangler rollback --name voxelwright -m "reason"
```

## Check what is live

```sh
cd engine && node test/sf-live.mjs --url https://voxels.world/
curl -s https://voxels.world/weather
```

`sf-live.mjs` opens the realm in Chrome with WebGPU at 25 Mbit/s and 40 ms. It checks the 10 MiB transfer budget, default arrival, credits, public branding assets and hidden developer controls.

## Limits

- Each request to `/releases/*`, `/bay/*`, `/weather` or `/api/*`, and on either site each request for a file that is not there ([why](../../guide/deploy.md#missing-files)), runs Worker code and counts against the Workers Free plan's 100,000 requests a day. A new visitor in Chromium makes about 220, so about 400 visitors a day fit (Safari and Firefox read most of those files as free `.br` copies). Past it those requests fail and the city stops loading until the daily reset. Workers Paid removes the cap, which is the owner's call. On `zahynailo` each view of a blog page, list or feed and each picture or clip of a post counts too; the front page and the files a build holds never do. Both Workers share the one daily limit, and past it the blog's pages fail as well. [What traffic costs](../../guide/deploy.md#what-traffic-costs) has the estimate at 10,000 to 1,000,000 visits.
- `POST /api/feedback` is limited to 5 a minute per address and 500 a day, with smaller daily limits on model calls and R2 uploads (`feedback-store.mjs`). With no R2 bound (the case today), a report's screenshot and trace are kept in the D1 table `feedback_blobs` (migration `0004_feedback_blobs.sql`, also created lazily on first write), inside the same daily blob cap. Each blob is held to 512 KB and all together to 150 MB (D1 allows 2 MB a value and 500 MB a free database); rows older than 30 days are deleted on the next write. The report row's `r2_shot_key` / `r2_trace_key` say where each went: `d1:<kind>/<report id>`, or `skip:too_large` / `skip:d1_full` when dropped. To read one: `node services/deploy/feedback-blob.mjs <report_id> --out <dir>` (queries D1 through `cf d1 query`, writes `<id>.shot.jpg` and `<id>.trace.json.gz`; `--db` or `FEEDBACK_D1_ID` picks the database). Apply the migration with `npx cf d1 migrations apply voxelwright-feedback` (no workflow does it for you). Before turning R2 on, give its bucket a 30-day expiry: `npm --prefix services/deploy exec -- wrangler r2 bucket lifecycle add voxelwright-feedback expire-reports --expire-days 30`, and the same for the bucket named in `DEV_FEEDBACK_R2_NAME` if dev has one.
- A static asset can be at most 25 MiB, and a version at most 20,000 files on the Free plan. `assemble.mjs` fails past either.
- A static host may not serve byte ranges, so the eggs fetch each clip whole before playing it.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are secrets of the `production` and `staging` environments. `push` to `main` targets `staging` (`dev.voxels.world`) only when `vars.DEV_DEPLOY == 'on'`; production deploys and GitHub Releases run only on `workflow_dispatch` (`target: production`) in the `production` environment.
