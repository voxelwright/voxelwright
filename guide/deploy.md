---
title: Deploy
description: How San Francisco reaches voxels.world and the blog reaches zahynailo.dev, from assembly to rollback.
---

Cloudflare Workers serve the game at `voxels.world`, the Studio at `https://voxels.world/studio/`, and the owner’s site at `zahynailo.dev`. Staging runs at `dev.voxels.world`. **`voxelwright`** serves the San Francisco realm at voxels.world. **`zahynailo`** serves the owner's front page and blog at zahynailo.dev. The Workers are built from one checkout by [services/deploy/](https://github.com/voxelwright/voxelwright/tree/main/services/deploy): pushes to `main` auto-deploy to `dev.voxels.world` (when `vars.DEV_DEPLOY == 'on'`), while production deploys (`voxels.world` + `zahynailo.dev`) and GitHub Releases run only on manual `workflow_dispatch`.

| Worker | Domains | Assets folder | Worker code |
| --- | --- | --- | --- |
| `voxelwright` | voxels.world, www.voxels.world and both legacy `voxelwright.world` bindings | `services/deploy/dist-world` | `worker.mjs` (entry point `world-worker.mjs`) for `/releases/*`, `/bay/*`, `/weather`, `/api/feedback`, `/api/admin/*`, and any request no file matches |
| `voxelwright-dev` | dev.voxels.world | `services/deploy/dist-world-dev` | `worker.mjs` (entry point `world-worker.mjs`; its own feedback D1 and, by default, nothing of prod's, and serves `X-Robots-Tag: noindex, nofollow`) |
| `zahynailo` | zahynailo.dev, www.zahynailo.dev | `services/deploy/dist` | `zahynailo-worker.mjs` (entry `zahynailo-entry.mjs`) for the owner-only `/blog/drafts/*`, `/blog/edit/*` and `/blog/api/*` (behind Cloudflare Access) and for the blog's public pages, feeds and post files, all from [the post store](#the-blog-drafts-and-publishing-without-a-deploy); also any request no file matches. Everything else stays free static assets |
| `voxelwright-studio-paths`, `voxelwright-studio-dev` | `voxels.world/studio/*`, `dev.voxels.world/studio/*` | `services/deploy/dist-studio` | `studio-worker.mjs` serves mounted Audio endpoints and Studio assets. |
| `voxelwright-redirects` | Nine legacy game, Studio and Audio Studio hostname routes | — | `legacy-worker.mjs` redirects by hostname. |

One [cloudflare.config.ts](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/cloudflare.config.ts) describes all targets. `cf deploy --mode world` picks `voxelwright`, `cf deploy --mode world-dev` picks `voxelwright-dev`, Plain `cf deploy` picks `zahynailo`. Run `node services/deploy/studio-edge.mjs studio`, `studio-dev` or `redirects` to pass the zone routes from `public-routes.mjs` to Wrangler. [wrangler.config.ts](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/wrangler.config.ts) points each mode at its folder. None of the Workers has a `workers.dev` address (`workersDev: false`), so nothing reaches them without the zones' rules in front.

## How a request is answered

```mermaid
flowchart TD
  L[Legacy host] --> LR[301 to the canonical host]
  V[voxels.world request] --> VR{Zone redirects}
  VR -- "/blog or /blog/..." --> Z
  VR -- otherwise --> VW{Path}
  VW -- "/studio or /studio/..." --> SP{Studio path}
  VW -- "/weather" --> W[worker.mjs asks api.weather.gov]
  VW -- "/releases/*, /bay/*" --> B[worker.mjs sends the .br copy]
  VW -- "POST /api/feedback" --> FB[D1 + optional R2 202 + async Jev]
  VW -- "GET / PATCH /api/admin/hotspots" --> HS[Access-gated multi-city hotspots]
  VW -- everything else --> SA[static assets in dist-world]
  Z[zahynailo.dev request] --> ZR{Zone redirects}
  ZR -- "/ with a realm query key" --> V3["301 to voxels.world/"]
  ZR -- "www.zahynailo.dev" --> Z2[301 to the apex]
  ZR -- otherwise --> ZA[static assets in dist]
  SP -- "Audio APIs, auth, MCP and media" --> AW[Audio Worker and fallback assets]
  SP -- "Hub, podium, finish and Audio UI" --> SS[static assets in dist-studio]
```

Cloudflare runs a zone's Single Redirect rules before either Worker. Then each Worker answers from its static assets, with `runWorkerFirst` sending the configured dynamic paths to Worker code. Every one of those calls counts against the Workers Free plan's 100,000 requests a day. On `zahynailo.dev`, the front page and every file the build holds are static assets. Each view of a blog page, list or feed is one Worker call, and so are each picture or clip of a post and each [request for a file that is not there](#missing-files).

### The blog: drafts and publishing without a deploy

The posts are not part of the build. They live in a store of their own on Cloudflare: the D1 database `zahynailo-blog` holds the Markdown, the rendered pages and every earlier version, and the R2 bucket `zahynailo-blog-media` holds pictures, clips and models. Saving, publishing and reading need neither GitHub nor a deploy. A deploy is for the site's code and design.

`zahynailo-worker.mjs` serves both sides:

- **The owner's editor** at `https://zahynailo.dev/blog/drafts/` and `/blog/edit/<slug>/`, behind Cloudflare Access.
- **The public blog**: posts, lists, tags, feeds, sitemap, Markdown twins and the posts' files.

**What a post is.** Each save adds a version, which is never changed afterwards. A post points at two of them: the one the editor opens and the one readers see.

| Action | What changes |
| --- | --- |
| **Save draft** | The editor's version. Readers see nothing new, also when the post is already published. |
| **Post**, **Publish changes** | Readers get the editor's version, files included. |
| **Discard changes** | The editor goes back to the published version. |
| **Unpublish** | The post and its files answer 404. It stays as a draft. |
| **History** | View any version, restore it as a draft, or make a version that was published live again. |

A save that started from an older version than the stored one is refused (`If-Match`), so two open editors cannot overwrite each other.

**What readers get.**

1. The owner's browser renders the post on publish with the build's own renderer (`/blog/vendor/publish/render.js`), because colouring code takes more processor time than the Workers Free plan allows a request.
2. The Worker draws the page around it with the site's own generator and the build's `/blog/vendor/shell.json`, so pages always use the current build's styles.
3. Pages are kept in Cloudflare's edge cache under the build and a number that grows with every change a reader could notice. A publish, update or unpublish moves the number, so nothing has to be purged. Other readers see it within about five seconds.
4. If D1 is down, readers keep getting the pages cached under the last number for up to ten minutes. An empty store answers `503`, so it can never pass for a blog.

After a deploy that changes how posts are rendered, the drafts page offers **Refresh**, which renders the published posts again. Their words do not change.

The build holds no post and no page of the blog, so those addresses are [files that are not there](#missing-files), and the Worker answers them from the store. Assembly refuses a build with posts in it, because its pages would be sent instead.

**Copies on GitHub.** After a publish, the Worker writes the post's Markdown to the branch `blog-backup`. An hourly run repeats what GitHub missed, and the drafts page says when a copy is behind. The repository is public, so only published posts go there. Drafts and unpublished changes exist in the database only, and an unpublished post is taken off the branch, though git keeps its history. For a full copy, drafts and files included, see [backups](/backups).

**Settings.**

1. Protect `zahynailo.dev/blog/drafts*`, `zahynailo.dev/blog/edit*` and `zahynailo.dev/blog/api/*` with a Cloudflare Zero Trust Access application that allows only the owner's email.
2. Set the Worker secrets `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `OWNER_EMAIL`. Without them every editor and API route fails closed (`401`/`503`).
3. For the copies, set `GITHUB_TOKEN`, a fine-grained token on the repository with `Contents: Read and write`. `GITHUB_BACKUP_REPO` and `GITHUB_BACKUP_BRANCH` name another place. Without a token, only the copies stop.
4. For agents, make an Access service token, allow it in the application with a **Service Auth** policy, and put its client ID in `ACCESS_SERVICE_TOKEN_CN`. An agent can read and save drafts with [the `blog` script](/site#posts-and-embeds). The Worker refuses it everything that changes what readers see, and script files.

### Moving the posts to the store

Done once, by someone signed in to Cloudflare. Until step 2 is committed, `publish.sh` and `ship.mjs` refuse to deploy zahynailo.dev, because without a store every post would be gone.

1. Turn on R2 in the Cloudflare dashboard. Its checkout is free to start with; the free allowance is 10 GB, and more is billed. The blog uses far less.
2. Make the database and the bucket, then put the printed `database_id` in `BLOG_DB.id` in `services/deploy/blog-db.mjs`:

   ```sh
   cd services/deploy
   npx wrangler login
   npx wrangler d1 create zahynailo-blog
   npx wrangler r2 bucket create zahynailo-blog-media
   ```

3. Bring the posts over. Without `--write` it only lists what it would do. With it, everything is written, read back and compared:

   ```sh
   npm --prefix services/site run build
   node services/deploy/blog-import.mjs --remote
   node services/deploy/blog-import.mjs --remote --write
   ```

4. Merge, then run the `deploy` workflow with `target: site`. A live check fails, and rolls back, if the blog lists no post.
5. Open the drafts page, compare a few posts, and publish a small change.
6. Run step 3 again if a post was saved in the old editor between the import and the deploy. The import adds or updates only posts nothing else has written to.
7. Remove `services/site/posts/` from `main`. The drafts there stay readable in the public repository's history.

To go back before step 7, roll the Worker back: the earlier version reads the posts from GitHub and its own build. Posts written since stay in the store.

## Assembly

[assemble.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/assemble.mjs) turns one realm build and one site build into the two folders. It refuses to run unless `engine/dist-sf/sf/index.html` (skipped with `--site-only`), `services/site/dist/index.html`, `services/site/dist/blog/vendor/shell.json` and `engine/dist-sf/landing/index.html` (skipped with `--world-only`) exist.

- **`services/deploy/dist`** is `services/site/dist` (the front page at `/` and `/lite/`, the blog's styles, scripts and shell under `/blog/`, but no posts, `/robots.txt`, `/404.html` and the site's `_headers`) with the live city laid behind the front page's still. [landing.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/landing.mjs) takes the realm build's `landing/` folder (`engine/sf/build.mjs`), puts its files beside the site's, writes the address of its `view-<hash>.json` on the page's `<html data-view>` and adds the files' caching to `_headers`. The folder holds the view's code and the release objects it reads, each under `releases/` and `bay/` beside its stored Brotli copy, and a binary one only as that copy. `engine/page/stored.ts` reads the copies on the page and in its workers, so they are plain static files that this Worker runs no code for. A browser without WebGPU, `?view=2d`, reduced motion or a failed engine keeps the still and its links. A missing `landing/` folder fails assembly instead of silently publishing the still alone, and `--site-only` needs only `landing/` from `engine/dist-sf/`. See [the site](/site#the-front-page-at-%2F).
- **`services/deploy/dist-world`** is the production realm. `--dev` writes the staging realm to **`services/deploy/dist-world-dev`**, and `--world-only` skips `services/deploy/dist` and needs no site build. Both lift the realm build’s `sf/` folder to the root. Assembly then:
  - enables the launch rules on production, names the master that servers are found through (`WORLD_MASTER`), and omits street race files from both the public build and its offline inventory in `current.json`. Staging keeps developer controls and race data for testing;
  - marks `index.html` `data-opens="map"`, so the realm opens straight on the map (the first view is zahynailo.dev's now; `?first=1` keeps it), gives it the title `voxels.world — San Francisco`, a description, the voxel globe favicon, its canonical and Open Graph and X tags, and points its `/blog/` links at zahynailo.dev;
  - publishes the Vox Zakon wordmark at `/logo.png` and the 1200 × 630 social card at `/og.png`;
  - adds the PWA manifest (`/manifest.webmanifest`, `display: "fullscreen"` with `standalone` fallback, `focus-existing` launch handler, and Garage and Resume shortcuts, plus Quick Race in development builds where racing is enabled), Voxelmorphism PNG icons under `/icons/` (`192`, `512`, `maskable` and `apple-touch-icon`), iOS/mobile web-app meta tags and a build-stamped `/sw.js` service worker (precaching the engine shell, retrying transient 5xx/network errors on content-hashed `/assets/*` before caching, caching release metadata in a bounded LRU bucket with a 12 s fetch timeout and single-pass buffering that prunes superseded releases when `/current.json` advances, serving `/bay/*` stale-while-revalidate and keeping `/weather` cached for offline fallback);
  - writes `/robots.txt`, a dark `/404.html` in the realm's `#10141a`, `_headers` (below), and `_redirects`, which serves the game at a friend's link ([deploy README](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/README.md#friends-links-and-the-master));
  - keeps `.br` copies only under `releases/` and `bay/`, where the Worker sends them;
  - drops the plain copy of a `.bay`, `.far`, `.bin` or `.pack` file under those folders when its `.br` copy exists;
  - leaves out the release's street graphs (`releases/<pin>/graph/`), which no page code asks for. Of its [generated buildings](/sf-release#the-generated-city) (`releases/<pin>/houses/city.hse`) it keeps only the `.br` copy, because the plain one is over the 25 MiB a file may have, and it checks that copy against the release's manifest.

[world-launch.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/world-launch.mjs) adds the inline browser check. A supported browser preloads the engine and loader assets in the document head; if a transient module fetch error (`TypeError`) hits while online, it automatically reloads once (guarded via `sessionStorage` for 30 s) before showing the retry fallback card. Visitors in a recognized social app browser or a browser without WebGPU get instructions and a copyable link. The fallback and metadata are part of the static HTML.

To regenerate the wordmark, favicon, app icons and social card from the approved globe, run `node services/deploy/make-icons.mjs` with ImageMagick and FreeType installed. The generator uses `services/deploy/icons/icon-512.png`, Vox Zakon Text and the rainy-night Columbus Ave postcard (`engine/sf/loaders/card-columbus-wide.webp`), and `assemble.mjs` stamps `og:image` and `twitter:image` with `/og.png?v=<8-char sha256>` for cache busting.

### Headers on voxels.world

| Path | Headers |
| --- | --- |
| `/*` | `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `Permissions-Policy: camera=(), microphone=(), geolocation=()` and the CSP |
| `/current.json` | `Cache-Control: no-cache`, so a new pin shows at once. The SF pointer and shell also carry the SHA-256 of the place rules. Their filename changes with the pack, and cached older shells keep their original pack. |
| `/sw.js` | `Cache-Control: no-cache`, so service worker shell updates take effect promptly |
| `/build.json` | `Cache-Control: no-cache`: the live build and the earlier builds whose chunks are still served (below) |
| `/manifest.webmanifest` | `Content-Type: application/manifest+json; charset=utf-8` and `Cache-Control: public, max-age=3600` |
| `/icons/*` | `public, max-age=604800, stale-while-revalidate=2592000` |
| `/loading-*.webp`, `/loader-*` | `public, max-age=31536000, immutable`: the loader's postcards, and the pictures of earlier builds, are named by their content |
| `/assets/*` | `public, max-age=31536000, immutable`: content-hashed ES module bundles, shared chunks, workers and `core-<hash>.wasm` |
| `/kit/voxelmorphism-*.css` | `public, max-age=31536000, immutable`: content-hashed Voxelmorphism stylesheet |
| `/kit/fonts/*`, `/page/sound/ai/*` | `public, max-age=604800, stale-while-revalidate=2592000` |
| `/sculpted/*` | `public, max-age=86400, stale-while-revalidate=604800`: shipped 5-tier sculpted `VLOD1` + `GLB2` car packages served directly from static assets without invoking the Worker |

Normal release tile and pack requests bypass Cache Storage, including their Brotli variants. For explicit Place downloads, Background Fetch completion events temporarily stage the responses in Cache Storage until the game can verify them and import them into origin-private storage. The engine keeps them in origin-private storage by content hash, so changing the active release can clear the shell cache without discarding unchanged city data. A Place kept for offline play lives in that store too. Its release's wire.json, which lists each object's size as sent, is release metadata and stays in Cache Storage ([keeping a Place](/sf-release#keeping-a-place-on-the-device)). The [SF cold-drive check](/sf-release#loading-metrics-and-caching) counts requests reaching the simulated network through the service worker and engine storage fixtures.

[worker.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/worker.mjs) holds the security headers once (`securityHeaders`, `worldCsp`). Assembly writes them into `_headers` and the Worker sets them on every answer it makes. The CSP allows scripts from the realm itself, WebAssembly (`'wasm-unsafe-eval'`) and YouTube's player (the car radio). It allows no inline script except the page's own: assembly hashes each inline `<script>` of the published pages, after every rewrite, and lists each `'sha256-…'` in `script-src`. Styles may be inline. Images, media and workers may come from `blob:`; frames from YouTube; connections from the realm, the AI providers, any `https:` and `wss:` (a player's own provider and the lobbies). It forbids plugins and `<base>`, and only the realm and zahynailo.dev may frame it. A page that gains an inline script gets its hash at the next assembly; a script added to the page at run time is refused.

Assembly fails when two sources would write the same path, when a `_headers` line reaches 2,000 characters, when a folder holds more than 20,000 files, or when one file is over 25 MiB. Those are the Workers static assets and Free plan limits for one version.

### Missing files

A `_headers` rule matches a path, not a status. With `notFoundHandling: "404-page"`, the assets' own `404` for a chunk that is gone carried the `/assets/*` rule's `immutable`, and a browser could keep that answer for a year (#2432). A page left over from before a deploy asks for exactly such chunks.

So both sites set `notFoundHandling: "none"` in [cloudflare.config.ts](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/cloudflare.config.ts): a request that no file, redirect or rewrite matches runs the site's Worker, and [not-found.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/not-found.mjs) answers it with the site's `/404.html`, status `404` and `Cache-Control: no-store`. Files that are there are still sent without the Worker, with the caching above. Each miss, a crawler's guess included, counts as one Worker request against the account's daily 100,000.

One case is left: on voxels.world a missing `.br` copy under `/releases/` or `/bay/` still carries its folder's caching, because the `!/releases/*.br` and `!/bay/*.br` rules that keep the copies free also keep their misses away from the Worker. The Studio Workers keep `404-page`.

`cf-cache-status: HIT` on a `404` says nothing about that address: the assets answer `HIT` the first time a made-up path is asked for.

## Keeping earlier builds' chunks and releases

A Workers deploy replaces the whole asset set, and dev deploys on every push to `main`. A page still open on the build before then asks for a lazy chunk (the GTAO pass, say) or a tile under `/releases/<pin>/` that only its deploy had, gets 404s, and either loses the feature or streams holes into the world (#1732, #2264). So each world assembly keeps the earlier builds' `/assets/*` files and the previous live release's `/releases/<pin>/*` files for a day after another deploy replaced them ([carry.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/carry.mjs)):

- Every world folder gets `/build.json` (schema 2): the live build's id, commit, main script (`assets/main-<hash>.js`) and release pin; newest first, every build whose `/assets/` files it serves (each file with its SHA-256); and newest first, every release whose `/releases/<pin>/` files it serves, referencing `releases/<pin>/carry.json` by SHA-256 so `/build.json` stays small. A build's id is its commit plus a hash of its asset set, so redeploying one commit with other chunks counts as another build. Each earlier build and release records when it was first replaced, so redeploying the live build or release doesn't extend the others.
- The deploy workflow runs `assemble.mjs --carry-from <origin>`. It reads the live `/build.json` and keeps each earlier build until 24 hours after it was first replaced (up to 4,000 distinct `/assets/` files, clamped to remaining headroom under the 20,000-file Workers Free limit), plus earlier releases within 24 hours and up to `CARRY_MAX_RELEASE_FILES` (9,000 files, further bounded by remaining headroom). A real assembled release holds ~6,412–6,533 files (~6,701–6,822 total with non-release assets), so carrying 1 previous release (~13,100–13,400 total files) leaves ~6,600 files of headroom under 20,000. It fetches their files from the live origin under a 10-minute carry deadline (`CARRY_TIMEOUT_MS`); a build or release keeps a file in its list only when the bytes match its SHA-256, and malformed release indexes or non-regular entries are dropped rather than aborting assembly. Dev is behind Access, so that step has the Access service token. `--carry <folder>` reads an earlier output folder instead, which is how the deploy tests build A, B and C in turn.
- Carried files sit beside the new ones but never enter the service worker's precache or its shell version.
- `assemble.mjs` writes the shell version and precache list into `sw.js` by replacing its two placeholders, and stops the assembly when either is missing or doubled, so a build never ships the service worker's development defaults.
- A missing `/build.json` (the first deploy with this step), a list in another schema, an origin that does not answer, or hitting the carry deadline never fails the deploy: it logs a warning, publishes whatever was verified before the deadline, and the deploy goes on. The warning names the origin and the status or error code, never a header value, and an Access secret with a line break is never sent.

When a lazy chunk still fails to load past the carry window, [build-skew.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/build-skew.ts) reads `/build.json`. If the live main script differs from the page's own (or, where either is unknown, the live commit differs), the player sees "A new version is ready" with a Reload button. The save keeps their place, so the reload picks up where they left off. For now the GTAO pass and the GI voxelizer call it: they latch a failed lazy load and stay off for the session. When a release tile returns 404 after the carry window, `engine/page/recorder.ts` checks `/current.json` and tags the `tile_load_failure` anomaly with `reason: 'release_gone'` if the session's release is no longer live (#2264).

## Binary tiles and Brotli

Factory car records pin both desktop and phone meshes and any reusable wheel by hash; 5-tier sculpted car records pin their `VLOD1` base pack, `L0` hero GLB, and optional under-structure GLB by hash. The realm build keeps these streams out of `cars.pack` and stages them separately under `/husk/`, `/sculpted/`, and `/wheels/`.

The realm build writes a quality-11 Brotli copy (`<file>.br`) beside each release file. The Worker sends that copy byte for byte, so what crosses the wire is what the realm's checks measured. Static assets alone can't do this: an asset given `Content-Encoding: br` in `_headers` gets compressed a second time, and the edge sends `.bay`, `.far`, `.bin` and `.pack` files uncompressed.

For a `GET` or `HEAD` under `/releases/` or `/bay/`, [worker.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/worker.mjs) does this:

| Request | Answer |
| --- | --- |
| Accepts `br` (`takesBrotli` in [encoding.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/encoding.mjs): `br` with no `q`, or `q` above 0) and `<path>.br` exists | The `.br` bytes with `Content-Encoding: br`, `Vary: Accept-Encoding` and a type from the extension, sent with `encodeBody: "manual"` |
| No `.br` copy, or a client without `br`, and the plain file exists | The plain file |
| No `br`, and only `<path>.br` exists (a Brotli-only binary) | `406` with `Vary: Accept-Encoding` |
| Anything under `/releases/` that is sent | `Cache-Control: public, max-age=31536000, immutable`, because a release is named by its hash |
| Anything under `/bay/` that is sent (`200` or `304`) | `Cache-Control: public, max-age=86400, stale-while-revalidate=604800`: the bay's files change only when the realm is rebuilt |

Every answer, the `404`, `406` and the weather's included, carries the security headers above. The `.br` address is built by copying the request's URL and setting its path, so a path that starts with `//` never reaches another host.

Every WebGPU browser sends `Accept-Encoding: br`, so dropping the plain binaries costs real visitors nothing.

### Reading the copies without the Worker

The `.br` copies are also static assets: `runWorkerFirst` in [cloudflare.config.ts](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/cloudflare.config.ts) leaves out `!/releases/*.br` and `!/bay/*.br` (a `!` rule wins, and `*` matches across folders), so asking for one directly is free and runs no Worker. The edge sends their bytes as they are, without `Content-Encoding`, and `_headers` gives them the same `Cache-Control` as the table above.

[stored.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/stored.ts) asks for the `.br` copy of each release and bay file and decodes it. Release car assets (car JSONs, `.hms` hero meshes, `.png` surface masks, and Valet mesh fleet records) are read first from the already-downloaded `cars.pack` via `carsPackFetch` in [pack.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/pack.ts) (#1112), falling back to `stored.ts` only when packing is off, a member is absent, or a memory-constrained device has already evicted `cars.pack` from its LRU cache (avoiding re-fetching a multi-megabyte pack for a single lazy mesh); `engine/test/sf-live.mjs` and `engine/test/sf.mjs` verify against every downloaded pack's VXPK index that no packed member is also requested individually. `stored.ts` uses `DecompressionStream('brotli')` where the browser has it (Safari 18.4 and later, Firefox 147 and later). Elsewhere (Chromium) it uses a Brotli decoder built as wasm from `engine/core/brotli`, 59 KB on the wire and fetched only by browsers that need it. A decoded file, like a member read from a pack, is handed back as `new Response(bytes)` and its bytes are never detached afterwards: WebKit keeps the buffer rather than copying it, so detaching it gave iPhones empty files and a loader that never finished (#1401; `engine/test/webkit-response.mjs` makes the Node checks read as WebKit does). The page's files are decoded in a worker, never on the page's thread (the `engine/core/brotli` has the measurements). A file without a copy (Brotli did not make it smaller), a copy that will not decode, a decoder that will not load, or a failed ask falls back to the plain address and the Worker. stored.ts stops asking for copies only on a host that has none (the page server): after three missing copies in a row whose plain files answer, and none ever found.

## The weather endpoint

`GET /weather` (or `HEAD`; any other method gets `405` with `Allow: GET, HEAD`) answers San Francisco's weather now for the realm's "SF now" sky. The Worker reads the last eight observations from the National Weather Service's SFO station (`api.weather.gov/stations/KSFO`), takes the newest one that reports cloud layers, and answers:

```json
{ "observed": { "time": "<ISO time>", "present": ["<raw weather>"], "clouds": ["<layer amount>"], "ceiling": null, "visibility": null } }
```

`clouds` lists each layer's amount (`FEW`, `BKN`, `OVC` and so on). `ceiling` is the lowest base among the broken, overcast and obscured layers, and `visibility` the station's figure, each as the service gives it, or `null`. The Worker names itself to the service as `voxels.world (https://voxels.world)`. The upstream answer is cached ten minutes at the edge, and a failed one a minute, so an outage still costs one call a minute; the response is kept five minutes in the browser. If the service fails, the Worker answers `502` with `{ "error": ... }` and `no-store`, and the sky keeps its own weather.

## Community pin-reporting

The feedback context keeps `behindLoader` on each anomaly and `gpuIntervalMs` in the summary and frame stall details. The client section includes `loaderDismissedAtMs` relative to recorder start, `inFlightAtDismiss`, `completedAfterDismiss` and up to 16 completed pipeline labels of 64 characters each. A zero `latePipelineCompileCount` can coexist with boot compiles finishing during play.

`POST /api/feedback` accepts same-origin `multipart/form-data` (compact `meta` JSON, gzipped `trace`, and binary JPEG/WebP/PNG `screenshot`) or JSON submissions, stores report metadata, compact sanitized `context_json` (preserving `sessionId`, deployed code `commit` from `build`, client viewport/settings plus the adapter (`gpu`: vendor, architecture, device, description), the resolution governor (`governor`), `targetFps`, the resolution setup (`resolution`), the per-pass GPU timing breakdown (`gpuPassMs`: `totalGpuMs`, `marchMs`, and pass buckets, #1596), and bounded `latePipelineCompiles` / `latePipelineCompileCount` post-loader shader compile telemetry (#1610), copied field by field and never the user agent, numeric session `summary`, looked-at `pick.material`/`pick.distanceM`/`pick.nearVehicle`, and up to the 12 most recent structured anomalies with `where` and `detail` fields within the 8 KiB cap), and `(city_id, grid_cell)` hotspot rows in D1 (`FEEDBACK_DB`, `voxelwright-feedback`, migrations `services/deploy/migrations/0001_feedback.sql` and `0002_feedback_triage.sql`) plus raw blobs in R2 (`FEEDBACK_R2`) when bound. With no R2 bound, the screenshot and trace go to the D1 table `feedback_blobs` instead (migration `0004_feedback_blobs.sql`; at most 512 KB each and 150 MB in all, rows older than 30 days pruned on write), and the row's `r2_shot_key` / `r2_trace_key` reads `d1:<kind>/<id>` or `skip:<reason>`; `node services/deploy/feedback-blob.mjs <report_id> --out <dir>` reads them back. It returns `202 Accepted`. In `services/deploy/cloudflare.config.ts`, `FEEDBACK_DB` (by explicit UUID) and `AI` are bound on `world` and on `world-dev`, whose database is its own (`voxelwright-feedback-dev`; the variables `DEV_FEEDBACK_DB_ID` and `DEV_FEEDBACK_DB_NAME` override it), while `FEEDBACK_R2` stays behind `FEEDBACK_R2=on` (or `FEEDBACK_STORAGE=on`) until R2 is enabled on the Cloudflare account; if `FEEDBACK_DB` is unavailable, `/api/feedback` returns `503` and clients queue submissions offline in IndexedDB. Classification runs asynchronously inside `ctx.waitUntil(...)` via `services/deploy/jev-classifier.mjs` (`env.JEV_URL`, Cloudflare Workers AI `env.AI` defaulting to `@cf/ibm-granite/granite-4.0-h-micro`, or deterministic fallback), outputting `{ bucket, pipeline_system, canonical_issue, severity }`, while keeping `spot` chip reports (including comment-free `"This spot looks wrong"` submissions about a building or road) anchored to `spot_wrong` / `bay_geometry` rather than background session anomalies or `hud_ux`.

What the endpoint can cost is bounded (`services/deploy/feedback-store.mjs`), whoever is asking:

| Limit | Value | Past it |
| --- | --- | --- |
| Reports from one address (`FEEDBACK_LIMITER`, a rate limit binding; counted per Cloudflare location, so approximate) | 5 a minute | `429`, `Retry-After: 60`, before the body is read |
| Reports stored in a UTC day (`FEEDBACK_DAILY_REPORTS`, counted in the D1 table `feedback_budget`, migration `0003`) | 500 | `429` with `Retry-After` until midnight; nothing is written |
| Reports a day classified by a model (`FEEDBACK_DAILY_AI`) | 300 | The deterministic heuristic classifies |
| Reports a day that keep a trace and screenshot, in R2 or the D1 fallback (`FEEDBACK_DAILY_BLOBS`) | 75 | Only the D1 row is kept |

A D1 write that is refused (a daily quota used up, or a full database) answers `503` with `Retry-After`, and tries to give its place in the day's budget back, unless one of its files already reached R2. An R2 upload that fails loses only that file: the report is still stored, without its key. The page keeps a report that got `429` or `503` and sends it again on a later visit or when the network returns. It keeps at most 20 reports and 25 MB (`FEEDBACK_QUEUE_MAX_ITEMS`, `FEEDBACK_QUEUE_MAX_BYTES`): a newer one pushes out the oldest, which is never sent. One address sending steadily can use up a day's 500 reports; the limit protects the bill, not the queue. Nothing prunes the report rows, which the 500 MB Free-plan database holds about 50,000 of; the D1 blob fallback is capped at 150 MB and prunes itself after 30 days.

Before turning R2 on, give the bucket a 30-day expiry, or its storage and bill only grow:

```sh
cd services/deploy
npx wrangler r2 bucket lifecycle add voxelwright-feedback expire-reports --expire-days 30
```

Run it again with the dev bucket's name when `DEV_FEEDBACK_R2_NAME` gives `dev.voxels.world` one.

All report text and classifier outputs are tagged `untrusted` (`trust_policy.never_feed_to_coding_agents: true`). `GET /api/admin/hotspots` and `PATCH /api/admin/hotspots` are gated by Cloudflare Zero Trust Access (`services/deploy/access.mjs`, Access application covering `voxels.world/api/admin/*`) with `Cache-Control: no-store` and `X-Robots-Tag: noindex`. Instead of opening one raw GitHub issue per player click, [hotspots.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/hotspots.mjs) lets the owner review clustered `(city_id, grid_cell)` hotspots (`list`, with `--target prod|dev`), promote verified clusters into one deduplicated GitHub issue (`promote`, wrapping untrusted player text for human triage), and mark them resolved for a release (`resolve` — automatically re-opening to `open` if a new report arrives in that grid cell later).

### Automated triage and owner-only urgent webhook

When the owner is signed in with Cloudflare Access on `voxels.world` or `dev.voxels.world` and opens the F8 feedback modal (`engine/page/feedback.ts`), the modal lazily calls `GET /api/feedback/capabilities` (never during normal play, preserving 0-Worker-request visits, and retrying on transient network failure). Only when `verifyAccessJwt` confirms the owner user JWT (`allowServiceToken: false`) and **both** `TRIAGE_WEBHOOK_URL` and `TRIAGE_WEBHOOK_SECRET` are set on the Worker does the modal unhide the **Address now** toggle (`feedback.urgent = true`). On `POST /api/feedback`, rate limiting runs before JWT verification; verified owner requests persist `ownerVerified: true` (and `urgent: true` when requested and configured) in `context_json`, while non-owner `urgent` flags are ignored. When authorized, the Worker claims a per-target D1 debounce window atomically (`feedback_triage_webhook`, migration `0005_feedback_triage_webhook.sql`, default `30 s`, released automatically on HTTP failure so the next report retries) and dispatches an HMAC-SHA256-signed (`X-Voxelwright-Signature: sha256=<hex>`) webhook payload containing only structured IDs (never player text) inside `ctx.waitUntil(...)`.

Both `voxelwright` (prod) and `voxelwright-dev` (dev) need `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `OWNER_EMAIL`, `TRIAGE_WEBHOOK_URL`, and `TRIAGE_WEBHOOK_SECRET` configured as Worker secrets for the toggle to activate on that host. Because Cloudflare Access issues a host-scoped `CF_Authorization` cookie, sign in to the realm's Access application on the same host (note: signing into Audio Studio's separate Access application on `voxels.world` can overwrite `CF_Authorization` with a different audience; verify the toggle live on both hosts before relying on it).

Outside the repository, T3 Code scheduled tasks run periodic polling and burst-coalesced urgent webhooks via [report-triage.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/report-triage.mjs) (`ingest`, `brief`, `promote`, `mark`, `can-merge`, `resolve`, `stale-summary`, `status`) following `.agents/skills/report-triage/SKILL.md`: fetching active reports with a 15-minute overlap window before reconciling merged PRs (so post-merge recurrences and async Jev classifications are never lost), syncing per-kind D1 blobs with bounded retries and a 32 MiB gzip cap, allowlisting client telemetry enums, tracking resolution per report ID (so resolving or ignoring one report never blinds a shared 25 m cell), omitting raw player text from public GitHub issues, and gating auto-merge behind live GitHub `can-merge` checks + explicit local reproduction + independent adversarial review + `--match-head-commit` for P0–P1 crash/perf/softlock fixes only.

## What traffic costs

voxels.world earns nothing, so a viral week must not become a bill. Requests for static assets (the page, the engine's JavaScript and WebAssembly, fonts, pictures, audio, and the stored `.br` copies under `/releases/*` and `/bay/*`) are [free and unlimited](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/). Requests for plain `/releases/*`, `/bay/*`, `/weather` and `/api/*` run the Worker, and those are what is counted.

Before #1113 (measured on voxels.world on December 9, 2026, with a new visitor in headless Chromium on a desktop-sized window):

- At 25 Mbit/s and 40 ms: the player's surroundings after 4.5 MB on the wire, which took between 2 and 9 s over three runs on a desktop with an integrated GPU; the whole view at 17 to 21 s (28 MB). Streaming goes on after that, to about 57 MB and 650 requests 45 seconds later.
- About **220 Worker requests** by the time the view around the player had settled (94–100 until the whole view after #1111). Standing still added none, and two minutes of walking (about 100 m) added two. Driving across the city loads more, which was not measured: the 1,000 in the table below is a guess for a long drive. (A visitor who saw every part of the city would ask for about 6,000 files.)

After #1113 (measured on voxels.world on December 10, 2026, with `node engine/test/sf-live.mjs --url https://voxels.world/` on commit `b8fad5f6f`):

- **1 Worker request** until the whole view (down from ~100–220), **97 stored `.br` copies** served as free static assets (`CF-Cache-Status: HIT`, no `Vary: Accept-Encoding`, no `Content-Encoding`), **81 of 81** release files Brotli, **4.76 MB** over the wire until the place is shown (8.1 s at 25 Mbit/s, 40 ms) and **27.94 MB** until whole. Streaming 15 s past whole fetched **219 `.br` copies** with **0 misses** and **0 additional Worker requests**; WebKit also decoded live `/releases/.../manifest.json.br` and `/bay/map.bin.br` natively through `DecompressionStream('brotli')`.
- That sole remaining Worker request was the `<link rel="preload">` for plain `manifest.json` in `engine/sf/build.mjs` (which `stored.ts` did not reuse because it fetched `manifest.json.br`). Pointing the preload at `${pointer.manifest}.br` removes that duplicate 238 KB fetch and is expected to bring a default visit to **0 Worker requests** on the next deploy when Brotli decoding succeeds (not yet measured live; if decoding fails to load, `stored.ts` falls back to plain Worker routes for the session, and `/weather` under "SF now" or `/api/feedback` still use the Worker). `engine/test/sf-live.mjs` fails at 20 or more Worker requests until whole.

### On the Workers Free plan

The bill is always $0, and the risk is an outage instead. The account gets 100,000 Worker requests a day, shared by all its Workers (Studio requests handled by Worker code and the staging `voxelwright-dev` too). Before #1113, ~220 Worker requests per visit meant about **400 visitors a day** (or 100 who drove around for long), after which tiles answered `429` until midnight UTC. With tiles, packs, far faces, cars and bay files served as free static `.br` copies, normal visits when Brotli decoding succeeds are expected to spend 0 Worker requests (1 measured live before the preload fix, plus 1 for `/weather` under "SF now", cached 5 minutes in the browser; visitors whose decoder fails still fall back to plain Worker routes), so the Free plan is no longer capped by city streaming.

### On Workers Paid

An estimate of one month's bill for Worker requests (shown below for the pre-#1113 traffic profile as a ceiling if a fallback ever routed tiles back through the Worker), from the [Workers](https://developers.cloudflare.com/workers/platform/pricing/) and [Workers Logs](https://developers.cloudflare.com/observability/pricing/) prices read on December 9, 2026: $5, which includes 10 million requests and 30 million CPU milliseconds, then $0.30 per million requests and $0.02 per million CPU milliseconds.

| Visits in the month | 250 Worker requests a visit | 1,000 Worker requests a visit |
| --- | --- | --- |
| 10,000 | $5 | $5 |
| 100,000 | $10 | $35 |
| 1,000,000 | $86 | $354 |

It assumes 2 ms of CPU and 2 KB of log per request, neither measured. The `voxelwright` Worker logs one request in twenty (`headSamplingRate`); logging every one would make the last cell about $830.

### Storage and models

`/api/feedback` is the only way a visitor makes the Worker write or run a model, and [its daily limits](#community-pin-reporting) keep each below its free allowance in normal use: about 6,500 D1 rows written a day (100,000 free), about 900 Workers AI neurons (10,000 free), and, once R2 is on with its 30-day expiry, under 9 GB stored (10 GB free). The D1 figure is not a ceiling: while D1 refuses report rows but still accepts the budget's, every retry writes a claim and its refund without using a place, up to about 14,400 rows a day for each address sending 5 a minute.

### What code cannot stop

A request that reaches the Worker counts even when the answer is `429`. A flood aimed at those paths uses up the Free day, or adds to the Paid bill. The one hard stop is a [Workers spending limit](https://developers.cloudflare.com/workers/platform/spend-management/) (Paid; in the dashboard under **Billing**, **Spend Management**). When it trips, Worker paths answer error `1103` until the next billing period or until it is raised, and static assets stay up. It takes effect with some delay, and it covers Worker requests and CPU only. Changing the plan or setting the limit is the owner's call.

## The data bundle

The release, the street graphs and the kept car live in `~/.village`, not in git. [data.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/data.mjs) carries them to CI and to a fresh clone running `./world` as one GitHub Release asset, and [data.json](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/data.json) names which one. The archive holds every file as Brotli beside an `index.json` that lists each file's `path`, `bytes` and `sha256`.

| Command | Where | What it does |
| --- | --- | --- |
| `node services/deploy/data.mjs pack` | The machine with `~/.village`, after the pin moves | Bundles the pinned release (its quality-11 copies from the realm build's cache), the street graphs and the kept car as Brotli in one `data.tar`. Uploads it as release `sf-data-<first 16 hex of the index digest>` unless that release exists, and writes `services/deploy/data.json` (`pin`, `digest`, `tag`). |
| `node services/deploy/data.mjs pack-local PIN DIRECTORY` | Anywhere with the staged release | Writes the archive and `data.json` into `DIRECTORY` instead of uploading. |
| `node services/deploy/data.mjs fetch` | CI and local builds | Restores the pinned bundle to `~/.village/engine`, checking the index digest and each file’s length and SHA-256, and links the release’s quality-11 Brotli copies into `~/.village/engine/sf/br` from `sf/br-release`. A matching stamp, manifest digest and file sizes let later builds reuse the restore. Pass `--force` to download and verify again, and `--prune-br` (automatic in CI) to prune dead packs and cap non-pack copies in `sf/br`. |
| `node services/deploy/data.mjs fetch /path/to/data.tar` | Bake machine | Restores a local copy of the bundle with the same pin, index and file checks. |

`fetch` downloads from GitHub, or from `VOXELWRIGHT_DATA_URL` when it is set (HTTPS, or HTTP on a loopback address: `127.0.0.1`, `localhost` or `[::1]`). A mirror serves `<tag>/data.tar` under that address, the layout `pack-local` writes. If the pin and `data.json` disagree, CI fails before it builds the realm, so nothing deploys. Commit `data.json` with the pin.

`./world` runs `fetch` with `HOME` set to `.voxelwright` in the checkout (`scripts/world.mjs`), so a local realm uses only its pinned inputs, even on the machine that packed them.

### Rebuilt buildings

No deploy ships a city with [rebuilt buildings](/sf-release) yet. [buildings.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/buildings.mjs) lets you rehearse one on your own machine: it packs a private selection, restores it from those bytes, and checks the city and the server built from it. It never uses the network.

One environment variable turns it on, only for the commands it is set for. `SF_BUILDINGS` is the absolute path of the `buildings.json` that `pack` wrote, outside the repository. Without it every build is the ordinary city, whatever files the checkout holds. `./world` drops the variable, and it is refused in CI, by `publish.sh` and by `ship.mjs`.

| Command | What it does |
| --- | --- |
| `node services/deploy/buildings.mjs pack SELECTION DIRECTORY` | Writes `DIRECTORY/<tag>/data.tar` and `DIRECTORY/buildings.json` (`pin`, `digest`, `tag`). It refuses a `DIRECTORY` inside the repository. The same selection gives the same archive. |
| `node services/deploy/buildings.mjs restore` | Checks the archive beside `$SF_BUILDINGS` and restores it to `~/.village/engine/sf/buildings/<digest>/`. |
| `node services/deploy/buildings.mjs check FOLDER [CORE...]` | Prints a built city's release, manifest and server core. With `SF_BUILDINGS` it fails unless the city is the pinned survey with exactly the packed buildings, and every `CORE` (a `core.wasm`, or the `.json` beside a packed server) is the [server core](/hosting#rebuilt-buildings) the city names. It compares the city’s hero placements, landmarks and tunnels with this checkout and refuses alternate street graphs at build time. The check also reads the landing’s pointer, first view, manifest, rules and local street and landmark files, including the compressed copies. Without the variable, only the ordinary pinned city passes. |

An archive holds the selection and only the files it names, each under one fixed name: `towers.twr1`, `crowns.crn1`, `plans.bpl1`, `far.json` and the far bands that `far.json` replaces. A selection made for another survey, a changed file, a link, or any other file or field is refused, both when packing and when restoring. A selection with measured tiers or crowns needs its matching skyline. Packing checks both sections against the staged release and refuses any roofs left in `kept`. The landing carries the same release pin as the city, without the offline download list. `far.json` lists survey keys, so treat the archive as private.

To rehearse, with the release staged:

```sh
OUT="$HOME/sf-rehearsal"
npm --prefix engine run core -- --release
node services/deploy/buildings.mjs pack "$SELECTION" "$OUT"
export SF_BUILDINGS="$OUT/buildings.json"
node services/deploy/buildings.mjs restore
node engine/sf/build.mjs --br-only releases/,bay/ --out "$OUT/dist-sf" \
  --placed-things games/voxels-world/places/sf/placed-things.mjs
node scripts/packages.mjs --only server --platforms linux-x64 --built-core
node services/deploy/buildings.mjs check "$OUT/dist-sf" engine/page/core.wasm dist-packages/voxelwright-server-*.json
unset SF_BUILDINGS
```

With `SF_BUILDINGS`, `engine/sf/build.mjs` needs an `--out` of its own and [`--placed-things`](/sf-release), and takes none of `--buildings`, `--fast`, `--staged`, `--from`, `--far`, `--houses` and `--traits`. It stops before it clears its output if the selection is for another pin or is not restored exactly, or if the list of placed things is missing or broken.

Nothing rebuilt can ship. `assemble.mjs` refuses a build whose city or landing has rebuilt buildings, with or without the variable, so none reaches the deploy folders. `publish.sh` and `ship.mjs` run `check` on every folder before they upload it.

A later change can lift that once all of this is in place:

- **A private source.** This repository's releases are public, and `data.mjs fetch` reads only them, so the archive has to come from the private media repository with the token the egg media uses. A rebuilt city's landing and Brotli copies must also stay out of the Actions caches: they hold its rules, and a pull request's run can restore what `main` saved.
- **A choice in the workflow.** Turning it on needs an explicit input or variable that the build, the check and the cache keys all read. A committed file would switch every build at once, dev included, because a push to `main` deploys dev. A `target: site` run has to stay ordinary, or be checked too, since the landing carries the rules.
- **The server first.** The `server` job runs after the site is live, and starts the packed server only on the generated town. A rebuilt city refuses a server with another core, so the order has to be: build, pack a server from the same core file, start it on the assembled city, publish the server, then the site. Pass that core on as an artifact, not through a cache.
- **A ready host.** The shared server needs `--separate-building-worlds` first ([steps](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/play-server/README.md#before-the-site-moves-to-rebuilt-buildings)).
- **A world that lasts.** The release's name covers the cores, landmarks, marks, kerbs, places and rules, so most merges to the engine core give the city a new name, and with it a new, empty world. A production deploy should compare the built release with the live one and stop unless an input names the new one. Pinning the core alone would let the page and the core drift apart: deploy from one commit for as long as a world should last.
- **A way to follow the survey.** A selection fits one pin, and each new car moves the pin (`engine/sf/ship-cars.mjs`). A command has to prove that the building tiles and far bands are the same under the new pin and pack the selection again, before `ship-cars.mjs` writes the pin.

## Ship

From a clean checkout with the pinned data present:

```sh
npm --prefix services/deploy run ship
```

[ship.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/ship.mjs) runs these steps in order:

<Steps>
  <Step title="Check">
    Refuses a dirty working tree (unless `--allow-dirty`). Fails fast if `npx cf accounts list` fails, which means the local `cf` CLI is not signed in.
  </Step>
  <Step title="Build">
    `npm --prefix engine run core` with `--release` (the full-LTO build, not the fast local one), `node engine/sf/build.mjs`, `npm --prefix services/site run build` and `node services/deploy/assemble.mjs`. It uses `VOXELWRIGHT_EGG_MEDIA`, or `~/.village/engine/sf/eggs/media` when that folder exists, unless `--public` is passed.
  </Step>
  <Step title="Deploy">
    Each folder must hold the pinned release as it is (`buildings.mjs check`). A city with [rebuilt buildings](#rebuilt-buildings), or one built with other rules than this checkout's, stops here.
    A [measured building trial](/sf-release) has its own world identity. Keep its manifest, rules and survey tiles together. Rolling back restores the earlier release and its save.
    The public world deploy checks that the assembled game has every required Sonniss recording. Local builds read the private output of the [recording pack builder](https://github.com/voxelwright/voxelwright/blob/main/engine/sound/packs/README.md) or the directory set in `VOXELWRIGHT_RECORDED_SOUND`.

    For a manual world deploy, run `node engine/sound/packs/game-bank.mjs services/deploy/dist-world/page/sound/ai` before uploading. After it passes, use `npx cf deploy --mode world --message <HEAD sha>` for voxels.world, then `npx cf deploy --message <HEAD sha>` for zahynailo.dev.
  </Step>
  <Step title="Check what is live">
    For voxels.world: `/current.json` names the pinned release, `/bay/map.bin` answers, `/weather` answers, then `engine/test/sf-live.mjs` runs. For zahynailo.dev: `/` and `/blog/` answer `200`.
  </Step>
</Steps>

| Flag | Effect |
| --- | --- |
| `--dev` | Build (`assemble.mjs --dev`) and deploy only `dev.voxels.world` (`--mode world-dev`). |
| `--world-only`, `--site-only` | Deploy one Worker. |
| `--public` | Build with procedural eggs only. |
| `--skip-build` | Deploy whatever the last assembly left in the two folders. |
| `--skip-live` | Skip the live checks. |
| `--allow-dirty` | Ship uncommitted changes. The message still names `HEAD`. |
| `--dry-run` | Print the plan and stop, before the sign-in check. |

`ship` does not install packages, run tests, fetch the data bundle or roll back. Its live check fails when `/weather` fails, so an outage at the weather service fails a good deploy.

<Warning>
Production deploys (`voxels.world` + `zahynailo.dev`) and GitHub Releases do **not** run automatically on push to `main`: they require an explicit manual `workflow_dispatch` (`target: production`, the default). Pushes to `main` touching `engine/**`, `services/site/**`, `services/deploy/**`, `services/site/posts/**`, or `.github/workflows/deploy.yml` auto-deploy only to `dev.voxels.world` (`voxelwright-dev` in the `staging` environment) once `vars.DEV_DEPLOY == 'on'`.

The redirect rules are set by hand on the zones through the Rulesets API. No deploy touches them.

Changing the workflow, the environment or the redirects changes what the public internet sees, so it is the owner's decision.
</Warning>

## In CI

[deploy.yml](https://github.com/voxelwright/voxelwright/blob/main/.github/workflows/deploy.yml) splits staging and production on `main`:

The dev and production workflows read `SOUND_OVERLAY_TAG` to fetch the pinned recording inputs from the existing private media repository. The realm build embeds those recordings inside the game and both verify the assembled bundle before publishing, so a recording the pinned bank lacks stops the dev deploy first. Refresh the bank before you merge a new Sonniss cue.

To refresh the recording input, run `node engine/sound/packs/build-world.mjs --local` and verify it with `node engine/sound/packs/build-world.mjs --local --verify`. The processed bank is in `engine/.recorded-sound/`. Archive its manifest and clips as `recorded-sound.tar` with `manifest.json` at the root and its clip paths unchanged. Upload it to a release in the private media repository. Use a tag starting with `sound-overlay-` followed by the first 16 hexadecimal characters of the archive's SHA-256 digest. Point the `SOUND_OVERLAY_TAG` repository variable at that release. `EGG_OVERLAY_REPO` names the private repository, and the repository's `EGG_OVERLAY_TOKEN` secret gives the workflow read access. Both settings are shared with the [egg media overlay](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/README.md#private-egg-media).

- **Push to `main`** (when `vars.DEV_DEPLOY == 'on'`) or **`workflow_dispatch` with `target: dev`** runs in the `staging` environment, assembles with `node services/deploy/assemble.mjs --dev`, and calls `bash services/deploy/publish.sh dev` to deploy `voxelwright-dev` (`https://dev.voxels.world`) with live checks and rollback. It does not touch `voxels.world`, `zahynailo.dev`, or GitHub Releases.
- **`workflow_dispatch` with `target: site`** (triggered manually) runs in the `production` environment, assembles only `dist/` via `node services/deploy/assemble.mjs --site-only`, and calls `bash services/deploy/publish.sh site` to deploy `zahynailo` (`https://zahynailo.dev`) with live checks (including verifying `/blog/api/posts` fails closed without Access) and rollback. It does not touch `voxels.world` or create a GitHub Release.
- **Manual `workflow_dispatch` with `target: production`** (the default) runs in the `production` environment, assembles both `dist/` and `dist-world/`, and calls `bash services/deploy/publish.sh production` to deploy `voxelwright` and `zahynailo` side by side, followed by the `release` job (`node services/deploy/release.mjs`, optionally passing `inputs.notes` via `--notes-file -`).

Both paths share the same cached build pipeline. `site` and `production` stay in one concurrency group (`deploy-production`, `cancel-in-progress: false`) because both publish `zahynailo`, so concurrent runs could put an older build over a newer one. It fetches the private egg media when the `EGG_OVERLAY_TAG` variable names a release. Four things are cached between runs: the finished `engine/dist-sf/landing/` folder (exact-match only with no `restore-keys`, keyed by OS, Node/Rust/Binaryen versions, egg and sound overlay tags, and the hash of `engine/**`, `kits/**`, `games/**`, `services/deploy/data.json`, `services/site/lib/egg-overlay.mjs` and `.github/workflows/deploy.yml`, excluding Markdown and build outputs; `GITHUB_SHA` stays out so unchanged engine commits hit and a reused landing keeps the `realm.commit` that built it), the unpacked egg media (keyed by the release tag), the built core wasm (keyed by the `engine/core/**` hash and the Rust version, so a merge that leaves the core alone skips the Rust install and the release build) and the build-generated Brotli copies under `~/.village/engine/sf/br` (keyed by the pin, pack-grouping scripts and `bay/` generators, with `restore-keys` so unchanged packs are reused on misses). The 1.17 GB data bundle is always fetched from GitHub Releases in parallel with the other tracks rather than cached as a 6 GB directory; `data.mjs fetch` symlinks the release's quality-11 Brotli copies from `~/.village/engine/sf/br-release` so the `sf/br` cache carries only generated packs and `bay/` files, and prunes stale entries so cache size stays bounded. On a `target: site` cache hit for `engine/dist-sf/landing/`, the workflow skips the core cache, Brotli cache, Rust/Binaryen install, engine install, data fetch, core build and realm build, running only the site and deploy tracks before `assemble.mjs --site-only` and `publish.sh site`. On a `site` miss, or on `dev` and `production` runs (which probe the landing cache with `lookup-only: true`), the full realm build runs as before and saves `engine/dist-sf/landing/` when the key is new. The checkout is shallow; only the `release` job fetches history. The workflow's token is read-only, except in the `release` job that runs `release.mjs` after manual production verification passes.

Before a world Worker deploys, `publish.sh` runs `node services/deploy/migrate.mjs <dev|production>`, which applies the feedback database's pending `services/deploy/migrations/NNNN_*.sql` files with `wrangler d1 migrations apply --remote` and records each in the database's `d1_migrations` table (Wrangler backs the database up first and rolls a failed migration back; a failure stops the deploy before any upload). If the deploy's Cloudflare token has no D1 access (code `7403`), nothing is applied: the step warns in the run and its summary and the Worker still deploys. Both databases had `0001`–`0004` recorded as applied on 2026-12-14. A migration runs while the old Worker still serves, so it only adds tables, columns and indexes. `node services/deploy/migrate.mjs dev --list` shows what is pending.

[publish.sh](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/publish.sh) deploys either `voxelwright-dev` (`dev`) or `voxelwright` and `zahynailo` side by side (`production`), each with its own scratch files. Their builds take turns under a lock, because `cf deploy` writes into the same build output folder and two at once wipe each other's output. Each build and upload holds the lock; the live checks overlap. Before an upload, `buildings.mjs check` must find the pinned release as it is in the folder. Then each Worker is checked:

1. `wrangler deployments status` shows the new commit on 100% of traffic.
2. Pages answer `200`, retrying briefly while Cloudflare propagates the new Worker version: `/`, a friend's link (`/foggy-pelican-trolley`), `/build.json`, `/current.json` (matching the pinned release) and the pinned manifest for `voxels.world` / `dev.voxels.world`, and `/`, `/blog/` and `/blog/feed.xml` for `zahynailo.dev`, where `/blog/notes.json` must also list a published post (passing `CF-Access-Client-Id` / `CF-Access-Client-Secret` when configured).
3. For world Workers (`voxelwright` and `voxelwright-dev`), the plain manifest arrives from the Worker with `Content-Encoding: br` and the same length as its `.br` file in the assembled folder, and `<manifest>.br` itself arrives as a static asset (plain bytes, exact `.br` length, no `Content-Encoding` and no Worker `Vary: Accept-Encoding`).
4. For `zahynailo`, `landing-check.mjs` runs on the assembled `dist/` before the upload and on the live origin after it. On the live origin it first waits, up to about 90 seconds, for `/` to be the page just deployed: the edge can give the page before it for a while, and that page's assets are gone. Every asset the landing's code names must answer as itself, not the 404 page, stylesheets included. The release's manifest, the far model's landing cut and the bay's marks, kerbs and landmarks must answer as `stored.ts` asks for them: the `.br` copy, or the plain file when there is no copy, and a binary file only as its copy. With the eggs' media, `/eggs/lockers.json` and `/eggs/memes.json` must answer too (#2288).
5. For world Workers, an empty report (`POST /api/feedback` with `{}`) gets `400`, or `429` if the runner has hit the per-address limit, retried briefly. Neither writes anything, and both show the Worker has its `FEEDBACK_DB`; without it the answer is `503` and the game keeps every bug report offline. It does not show that the database accepts writes.

If a check fails after the upload, the script runs `wrangler rollback` for that Worker. Each outcome, and the traffic status after an error, goes to the Actions summary. In production, the two are independent: a failure on one rolls back only that Worker and leaves the other on its new version, and the step fails if either failed. `publish.sh` reads `GITHUB_SHA` and `GITHUB_STEP_SUMMARY` and uses GNU `stat`, so it runs only in Actions.

## Releases

Once `publish.sh production` succeeds for both production Workers on a manual `workflow_dispatch`, the workflow runs [release.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/release.mjs) to record the deploy as a GitHub Release. A failed or rolled-back deploy never publishes a release, and staging deploys to `dev.voxels.world` never publish one either.

- **Tagging.** Deploy releases use `vYYYY.MM.DD.N` in UTC (for example `v2026.11.26.1`, incrementing `N` for multiple deploys in one day) and set `make_latest: "true"`. This keeps live deploy releases clearly separated from `sf-data-*` data bundles and `eggs-overlay-*` media overlays.
- **Change range.** Each release covers every first-parent change on `main` since the previous deploy release tag. If a docs-only PR landed between deploys, or an earlier deploy failed before a fix merged, all newly live changes appear in the next release's notes.
- **Release notes.** Realm changes are grouped into player-facing topics (`Phone & Safari`, `Rendering, Lighting & Effects`, `Driving, Vehicles & Physics`, `San Francisco, Traffic & Crowds`, `Controls, UI, Creation & Gameplay`, `Audio & Radio`, `Engine Stability & Tooling`), alongside `Site & Blog`, `Deploy`, `Master Server`, `Documentation` and `Other`, with honest `closes` vs `refs` PR/issue badges. Multi-item releases with six or more changes use compact bullets so big batches stay scannable. When a pull request includes a `## Release notes` section (prompted by [the PR template](https://github.com/voxelwright/voxelwright/blob/main/.github/pull_request_template.md)), that prose is used verbatim (`none` collapses internal PRs to a compact bullet); otherwise `release.mjs` distills readable changes while stripping check logs, raw shell commands, test bullets, boilerplate refs, bot footers and local paths. `--notes-file <path>` (`-` for stdin) prepends curated release notes and `--update` updates an existing deploy release in place. Each release ends with live URLs, commit link, pinned SF city release and data bundle tag, changed areas, workflow run link and a full compare link.
- **Idempotency.** Re-running the workflow on a commit that already has a deploy release logs the existing release and exits cleanly without creating a duplicate.

Preview release notes locally before merging with `npm --prefix services/deploy run release -- --dry-run`.

## Roll back by hand

Select the Worker by name. Add a version ID after `rollback` to pick one.

```sh
cd services/deploy
npx wrangler deployments list --name voxelwright
npx wrangler rollback --name voxelwright -m "reason"
```

Rolling the code back to an older commit also needs that commit's data bundle, so never delete old `sf-data-*` releases.

## Redirects

`voxelwright-redirects` answers the legacy custom domains with `301` and keeps the request path and query.

| Legacy hosts | Destination |
| --- | --- |
| `voxelwright.com`, `www.voxelwright.com`, `voxelwright.world`, `www.voxelwright.world` | `https://voxels.world` |
| `studio.voxels.world`, `studio.voxelwright.com`, `studio.voxelwright.world` | `https://voxels.world/studio` |
| `audio.voxelwright.com`, `audio.voxelwright.world` | `https://voxels.world/studio/audio` |

Cloudflare evaluates Single Redirects before the Worker. Install `world-blog-rule.json` in the `voxels.world` zone to preserve world bookmarks under `/blog`. Update the two `zahynailo-realm-rule-*.json` rules in the `zahynailo.dev` zone so old game query links go directly to `https://voxels.world/`.

### Cloudflare cutover

- Confirm all three zones are active. Ensure the nine legacy names have proxied DNS and working TLS. Keep their existing Worker bindings through verification. Worker Routes overlay those bindings and can be removed for rollback. [Cloudflare Workers Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)
- Deploy the game build containing the save transfer page while the legacy game hosts still serve it. Verify `/save-transfer/` on the old and new hosts and allow time for players to download and import their saves before enabling the redirect. Existing saves at the destination are kept. The browser's multiplayer identity stays with the old hostname, so returning players on the new host get a new identity. [What the game remembers](/gameplay#what-the-game-remembers)
- Run the `studio` workflow on `main` with `STUDIO_SITE=on` and target `dev`. Check `dev.voxels.world/studio/*`. Staging can use the packaged public audio or its own Access audience, session key and backend. Keep production Audio credentials and backend writes out of staging.
- Provision `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `OWNER_EMAIL`, `SESSION_SECRET`, `AUDIO_ORIGIN_URL` and `AUDIO_ORIGIN_SECRET` on `voxelwright-studio-paths`, plus `ACCESS_SERVICE_TOKEN_CN` or `AUDIO_MCP_TOKEN` if used. Configure Access within `voxels.world/studio/audio/*` with owner protection on `/studio/audio/auth/login`. Keep listening pages, assets and public API reads reachable. If using service-token MCP, add `/studio/audio/mcp` to the same Access application with a Service Auth policy. If using bearer MCP, let the Worker authenticate it directly. [Cloudflare Access application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)
- Set the VPS service's public origin to `https://voxels.world` and restart it. Dispatch the `studio` workflow with target `production`, the verified `studio-<12 hex>` release tag and archive SHA-256 from staging. Game and Studio scripts share browser authority, including signed-in Audio access. Promote builds from trusted publishers only. Set `AUDIO_MCP_TOKEN` or the pair `AUDIO_ACCESS_CLIENT_ID` and `AUDIO_ACCESS_CLIENT_SECRET` in the GitHub production environment when MCP is in use so the live check exercises it.
- Confirm anonymous listening, owner sign-in and a protected read, and MCP at `https://voxels.world/studio/audio/mcp` before updating clients. Review the blog and old realm-query Single Redirects. After the save transfer window, run `node services/deploy/studio-edge.mjs redirects` and remove superseded Single Redirects or Access rules that intercept those hosts. Check deep paths and queries on all nine hosts. To roll back, remove the overlay Routes and restore the previous Access and DNS rules.

## Studio

The VWS-01 Studio Hub ships with its own bundled module, stylesheet, wordmark and switch sounds under `/studio/hub/`. Its map reads `/bay/map.bin` from the same-origin realm Worker and uses the game’s map renderer in WebGPU mode. Lite uses the same streets and coastline in a 2D canvas, with CSS hardware. The map uses the engine’s shared projection in `engine/runtime/utm.ts` to position the beacon at the browser’s saved place. The game releases stay on the realm Worker. [Studio Hub](/studio#the-studio-hub)

The Signal Desk in Finish & Fittings previews hardware independently until **Apply to workspace** saves the build in this browser. Studio and the game share those settings. The Hub’s **Light** dial updates the shared build as it turns.

The Studio assembly serves the UI Kit at `/studio/ui-kit` and its assets under `/studio/ui-kit/` (the Studio Worker normalizes `/studio/ui-kit/` to `/studio/ui-kit` with a 307 redirect). The Hub, Workbench and Finish & Fittings share an in-document navigator. The deployment health check probes the canonical workbench route. The legacy Studio redirect preserves `/ui-kit` and its query. [UI Kit](/studio#hardware-ui-kit-workbench)

The assembled output serves Audio Studio’s bundled UI, public fallback catalog and previews. The Worker handles the Audio subpaths `api/*`, `auth/*`, `audio/*`, `staging/*` and `mcp`. It removes the `/studio/audio` prefix before proxying to the VPS, so the local workbench still runs at `/`. [Audio workbench](/sound)

The Studio Worker answers cold visits and reloads of `/studio/*` from the Studio assembly (instant semantic HTML+CSS fallback with zero SF world packs), while the game page carries the unified [app shell](/engine-page#the-app-shell) (#1367, on by default; `?appshell=0` disables) so in-engine Game ↔ Studio transitions (`/` ↔ `/studio`, `/studio/podium`, `/studio/audio`, `/studio/finish`, `/studio/ui-kit`) run same-origin with `history.pushState()`, delta pack loading, SF world resource teardown, and VWS-01 map-zoom entry. On the local dev server (`engine/serve.mjs`), those five Studio routes serve the unified page directly (cold-booting Studio without SF world packs) while keeping `/studio/bootstrap` free for the Studio bridge.

Publish from a machine with the pinned SF release, whose folder of car records has each record and its sidecars (`cars` below). `--cars` publishes every sculpted vehicle in that folder. To publish only some, pass `--car <record.json>` for each in the order the models should appear.

```sh
node services/deploy/studio.mjs publish --cars "$cars"
```

Publishing checks the commit and uploads the `studio-<12 hex>` prerelease. By default it requests the staging deploy. The `studio` workflow runs on explicit dispatch with `STUDIO_SITE=on`. A merge cannot start it. Production requires the staged archive tag and digest, then checks the Hub, Podium, Finish & Fittings, public Audio, live VPS and configured MCP. Deploys can roll back the Worker version if those checks fail. Use `node services/deploy/studio.mjs assemble --local <folder of builds>` to assemble from disk.

## Related

- [services/deploy/README.md](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/README.md): commands for the egg media, the data bundle, redirects and checking what is live.
- [The site](/site): what `services/site/dist` holds.
- [The San Francisco release](/sf-release): what the pin names.
