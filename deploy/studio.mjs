// voxels.world/studio: the hub and the latest podium build,
// each the engine's page from its own commit with that commit's car bake (engine/podium/build.mjs).
//
//   node deploy/studio.mjs publish --car <baked car json> [--allow-dirty] [--allow-unpushed] [--replace] [--no-deploy] [--dry-run]
//   node deploy/studio.mjs assemble [--out deploy/dist-studio] [--cache <dir>] [--local <builds> | --release <tag> --sha256 <digest>] [--no-waveforms]
//
// The car is baked on the machine that has its sources (the workbench, ~/.village), never in CI, so a build is
// published from there: `publish` builds this checkout's podium with the car beside it, packs it, and uploads it as the
// GitHub prerelease `studio-<12 hex>` (never Latest, so the realm's releases keep that), then asks the `studio`
// workflow to deploy. Assembly mounts the showroom, Audio Studio and Finish & Fittings in one asset tree.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { all, copyRadioIcons } from '../engine/podium/build.mjs'
import { assembleAudio } from './assemble-audio.mjs'
import { AUDIO_PREFIX, STUDIO_PREFIX } from './public-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)
const podiumPreview = 'richter-k3.webp'

export const AUDIO_STUDIO = `${AUDIO_PREFIX}/`
/** The asset a studio release carries. */
export const PACK = 'podium.tar.gz'
/** Workers Static Assets on the Free plan: at most 25 MiB a file and 20,000 files a version. */
export const MAX_FILE = 25 * 1024 * 1024, MAX_FILES = 20_000

export const tagOf = (commit) => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`)
  return `studio-${commit.slice(0, 12)}`
}
export const isStudioTag = (tag) => /^studio-[0-9a-f]{12}$/.test(tag)

/** Timestamp used to choose a local build, or the release time when it was published. */
function publishedTime(raw, publishedAt = raw.builtAt) {
  const time = Date.parse(publishedAt)
  if (!Number.isFinite(time)) throw new Error('build has no publish time')
  return time
}

/** Studio's Content-Security-Policy. The Podium needs Wasm and workers. */
export function studioCsp() {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    // The workbench decodes the car's detail atlas by fetching it as a data: URL (workbench.ts decodeImageRgba).
    "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

export function studioHeaders() {
  return [
    '# voxels.world/studio (deploy/studio.mjs)',
    `${STUDIO_PREFIX}/*`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    `  Content-Security-Policy: ${studioCsp()}`,
    `${STUDIO_PREFIX}/index.json`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/podium/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/finish/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/${podiumPreview}`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/`,
    '  Cache-Control: no-cache',
    '',
  ].join('\n')
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const countLabel = (count, noun) => count ? ` · ${count} ${noun}${count === 1 ? '' : 's'}` : ''

/** The studio showcases are static. Older podium releases may supply a pre-v1 kit stylesheet. */
export function landingHtml(kitCss, { modelCount, cueCount } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Voxelwright Studio</title>
<meta name="description" content="Look at Voxelwright's newest car on the podium, or listen through the game's sound.">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${esc(kitCss)}">
<style>
  .studio {
    --studio-ground: #151413;
    --studio-grid: rgb(223 205 184 / 0.075);
    --studio-obsidian: #252321;
    --studio-graphite: #373532;
    --studio-rim: #48443e;
    --studio-well: #171614;
    --studio-ink: #f4ede3;
    --studio-muted: #c4bbb0;
    --studio-vermilion: var(--vx-vermilion, #FF4F24);
    --studio-emerald: var(--vx-stunt-green, #3ee8a0);
    --studio-edge: clamp(16px, 4vw, 48px);
    color-scheme: dark;
    margin: 0;
    padding-block-start: env(safe-area-inset-top, 0px);
    min-block-size: 100vh;
    display: flex;
    flex-direction: column;
    background-color: var(--studio-ground);
    background-image: linear-gradient(var(--studio-grid) 1px, transparent 1px),
      linear-gradient(90deg, var(--studio-grid) 1px, transparent 1px);
    background-size: 40px 40px;
    background-position: center top;
    color: var(--studio-ink);
    font: 400 1rem/1.45 var(--vx-font, system-ui, sans-serif);
    overflow-wrap: anywhere;
  }
  .studio, .studio *, .studio *::before, .studio *::after { box-sizing: border-box; }
  .studio p, .studio h1, .studio h2, .studio figure { margin: 0; }
  .studio-width {
    inline-size: 100%;
    max-inline-size: 64rem;
    margin-inline: auto;
    padding-inline-start: max(var(--studio-edge), env(safe-area-inset-left, 0px));
    padding-inline-end: max(var(--studio-edge), env(safe-area-inset-right, 0px));
  }
  .studio-header { padding-block: clamp(28px, 5vw, 46px) clamp(20px, 3vw, 32px); }
  .studio-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
  .studio-title h1 { font-size: clamp(1.5rem, 3.5vw, 2.25rem); line-height: 1.05; letter-spacing: 0.015em; }
  .studio-header > p { margin-block-start: 8px; color: var(--studio-muted); }
  .studio-live, .studio-label, .studio-caption, .studio-orbit {
    font: 400 0.75rem/1.3 var(--vx-mono, ui-monospace, monospace);
    letter-spacing: 0.035em;
  }
  .studio-live, .studio-meta {
    inline-size: fit-content;
    max-inline-size: 100%;
    padding: 3px 8px;
    border: 1px solid var(--studio-rim);
    border-radius: 999px;
  }
  .studio-live { background: #1b2720; color: #b6ddc8; }
  .studio-live span { color: var(--studio-emerald); }
  .studio-modules { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
  .studio-module {
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: clamp(12px, 2vw, 18px);
    border: var(--vx-mach-rim, 1px) solid var(--studio-rim);
    border-radius: var(--vx-mach-chamfer, 6px);
    background: var(--studio-obsidian);
    box-shadow: inset 0 1px rgb(255 239 211 / 0.055), 0 10px 26px rgb(0 0 0 / 0.27);
  }
  .studio-module .studio-label { font-weight: 600; }
  .studio-preview {
    position: relative;
    aspect-ratio: 16 / 9;
    inline-size: 100%;
    overflow: hidden;
    border: 1px solid #0d0c0b;
    border-radius: var(--vx-mach-chamfer, 6px);
    background: var(--studio-well);
    box-shadow: 0 0 0 1px #454039, inset 0 0 0 2px #100f0e;
  }
  .studio-podium img { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; object-fit: cover; }
  .studio-podium::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(transparent 65%, rgb(10 9 8 / 0.92));
    box-shadow: inset 0 0 0 2px rgb(10 9 8 / 0.85);
  }
  .studio-caption {
    position: absolute;
    z-index: 1;
    inset: auto 0 0;
    display: flex;
    align-items: end;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    font-size: 0.6875rem;
  }
  .studio-orbit { flex: none; padding: 2px 5px; border: 1px solid #817970; border-radius: 4px; }

  .studio-audio {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 23%;
    gap: 8%;
    padding: 5%;
    background: linear-gradient(155deg, #363431, #22211f);
  }
  .studio-scope {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 11%;
    gap: 5%;
    min-block-size: 0;
    padding: 5%;
    border: 1px solid #100f0e;
    border-radius: 5px;
    background: #111817;
    box-shadow: inset 0 0 0 2px #0d100f, 0 1px #4a4640;
  }
  .studio-traces {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    min-block-size: 0;
    border: 1px solid #3b4743;
    background-image: linear-gradient(transparent calc(50% - 0.5px), #43514b 50%, transparent calc(50% + 0.5px)),
      linear-gradient(rgb(185 222 201 / 0.10) 1px, transparent 1px),
      linear-gradient(90deg, rgb(185 222 201 / 0.10) 1px, transparent 1px);
    background-size: 100% 100%, 100% 20%, 10% 100%;
  }
  .studio-traces path { fill: none; stroke-width: 1.5; vector-effect: non-scaling-stroke; }
  .studio-traces .channel-a { stroke: var(--studio-vermilion); }
  .studio-traces .channel-b { stroke: var(--studio-emerald); }
  .studio-vu { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14%; }
  .studio-vu span {
    --studio-level: 73%;
    background: repeating-linear-gradient(to top, #111817 0 1px, transparent 1px 4px),
      linear-gradient(to top, #37bd83 0 56%, #dfb665 56% var(--studio-level), #39423c var(--studio-level));
  }
  .studio-vu span + span { --studio-level: 64%; }
  .studio-encoders {
    display: grid;
    grid-template-rows: repeat(2, minmax(0, 1fr));
    place-items: center;
    min-block-size: 0;
    border: 1px solid #2b1e15;
    border-radius: 5px;
    background: repeating-linear-gradient(93deg, rgb(34 20 10 / 0.22) 0 1px, transparent 1px 5px),
      linear-gradient(90deg, #493124, #76533b 42%, #513729);
    box-shadow: inset 0 1px #997357, 0 1px #514539;
  }
  .studio-encoder {
    position: relative;
    inline-size: 88%;
    max-inline-size: 4.5rem;
    aspect-ratio: 1;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: repeating-conic-gradient(from 12deg, #bd9b71 0 2deg, transparent 2deg 22.5deg);
  }
  .studio-encoder::before {
    content: "";
    inline-size: 82%;
    aspect-ratio: 1;
    border: 2px solid #4b371d;
    border-radius: 50%;
    background: repeating-radial-gradient(circle, rgb(98 67 31 / 0.16) 0 1px, transparent 1px 2px),
      conic-gradient(#c09a5e, #7d582e, #e7c791, #8f6b3c, #dbb879, #c09a5e);
    box-shadow: 0 0 0 2px #684a31, inset 0 0 0 1px #e0c395, 0 3px 4px #332116;
  }
  .studio-encoder::after {
    content: "";
    position: absolute;
    inset-block-start: 22%;
    block-size: 17%;
    inline-size: 2px;
    background: #352619;
  }

  .studio-description { flex: 1; color: var(--studio-muted); }
  .studio-description::before {
    content: "";
    display: block;
    block-size: 3px;
    margin-block-end: 11px;
    border-radius: 2px;
    background: #151412;
    box-shadow: inset 0 1px #0e0d0c, 0 1px #49433c;
  }
  .studio-meta { background: var(--studio-graphite); color: var(--studio-muted); font-size: 0.8125rem; }
  .studio-cta {
    display: grid;
    place-items: center;
    min-block-size: 44px;
    padding: 8px 12px;
    border: 1px solid #57534d;
    border-radius: var(--vx-mach-chamfer-sm, 3px);
    background: linear-gradient(#3c3935, var(--studio-graphite));
    box-shadow: inset 0 1px rgb(255 237 215 / 0.13), inset 0 -2px rgb(0 0 0 / 0.30), 0 0 0 3px #171614;
    color: var(--studio-ink);
    font-size: 0.875rem;
    font-weight: 700;
    letter-spacing: 0.055em;
    text-align: center;
    text-decoration: none;
  }
  .studio-cta-primary {
    border-color: var(--vx-vermilion-lo, #b8300f);
    background: var(--vx-vermilion-cap, linear-gradient(#ff7a55, var(--studio-vermilion) 48%, #e2401a));
    color: var(--vx-vermilion-ink, #1c0a05);
  }
  .studio-cta:active { transform: translateY(1px); }
  .studio a:focus-visible { outline: 2px solid var(--studio-ink); outline-offset: 4px; }
  @media (hover: hover) and (pointer: fine) {
    .studio-cta:hover { filter: brightness(1.1); }
  }
  .studio-footer { margin-block-start: auto; color: var(--studio-muted); font-size: 0.875rem; }
  .studio-footer > div {
    margin-block-start: 28px;
    padding-block-end: env(safe-area-inset-bottom, 0px);
    border-block-start: 1px solid var(--studio-rim);
    background: #201e1b;
  }
  .studio-footer p { margin-inline: auto; padding-block: 12px; }
  .studio-footer a { color: var(--studio-ink); text-underline-offset: 0.2em; }

  @media (max-width: 44rem) {
    .studio-modules { grid-template-columns: minmax(0, 1fr); gap: 16px; }
    .studio-cta { inline-size: 100%; }
    .studio-footer { text-align: center; }
  }
</style>
</head>
<body class="studio">
  <header class="studio-header studio-width">
    <div class="studio-title">
      <h1>VOXELWRIGHT / STUDIO</h1>
      <span class="studio-live"><span aria-hidden="true">●</span> LIVE WORKSHOP</span>
    </div>
    <p>Where the game's cars and sound are made, open to look at and listen to.</p>
  </header>
  <main class="studio-modules studio-width">
    <article class="studio-module" aria-labelledby="podium-title">
      <h2 class="studio-label" id="podium-title">01 // CAR PODIUM</h2>
      <figure class="studio-preview studio-podium">
        <img src="./${podiumPreview}" width="600" height="273" alt="Red Richter K3 under studio lights">
        <figcaption class="studio-caption">RICHTER K3 // CAR PODIUM <span class="studio-orbit">3D <span aria-hidden="true">↻</span></span></figcaption>
      </figure>
      <p class="studio-description">Explore the latest cars on a lit stage. Pick a model, turn around it, repaint it, or change the lights.</p>
      <p class="studio-meta">WebGPU${countLabel(modelCount, 'model')}</p>
      <a class="studio-cta studio-cta-primary" href="./podium/">OPEN THE PODIUM →</a>
    </article>
    <article class="studio-module" aria-labelledby="audio-title">
      <h2 class="studio-label" id="audio-title">02 // AUDIO STUDIO · AW-03</h2>
      <div class="studio-preview studio-audio" aria-hidden="true">
        <div class="studio-scope">
          <svg class="studio-traces" viewBox="0 0 280 140" preserveAspectRatio="none">
            <path class="channel-a" d="M0 70 Q9 70 17 73 T32 70 T47 62 T58 77 Q66 94 73 65 T86 50 T100 103 Q107 119 113 60 T126 37 T139 88 Q146 105 152 74 T164 53 T178 75 T192 73 T206 64 T221 76 T236 72 T249 67 T265 71 T280 70"/>
            <path class="channel-b" d="M0 72 Q9 66 18 70 T33 74 T46 68 T60 67 T75 75 T90 72 T104 62 T118 74 T132 79 T147 64 T162 66 T176 91 Q184 111 190 72 T203 44 T218 76 T232 83 T246 65 T261 68 T280 70"/>
          </svg>
          <div class="studio-vu"><span></span><span></span></div>
        </div>
        <div class="studio-encoders"><span class="studio-encoder"></span><span class="studio-encoder"></span></div>
      </div>
      <p class="studio-description">Every sound, song and radio station in the game: browse them, read how each was made, and play them.</p>
      <p class="studio-meta">${AUDIO_STUDIO}${countLabel(cueCount, 'cue')}</p>
      <a class="studio-cta" href="${AUDIO_STUDIO}">OPEN AUDIO STUDIO →</a>
    </article>
  </main>
  <footer class="studio-footer"><div><p class="studio-width">A part of <a href="/">Voxelwright</a> · <a href="./finish/">Finish &amp; Fittings</a> · Car Podium requires WebGPU</p></div></footer>
</body>
</html>
`
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

/**
 * Checks an unpacked build before it is served: only plain files and folders, each small enough for the host, and a
 * page whose record names the commit it is filed under. Returns its build.json.
 */
export function checkBuild(dir, commit) {
  tagOf(commit)
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), st = lstatSync(p)
      if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw new Error(`${relative(dir, p)} is not a plain file`)
      if (st.isDirectory()) walk(p)
      else if (st.size > MAX_FILE) throw new Error(`${relative(dir, p)} is ${(st.size / 1048576).toFixed(1)} MiB, over the host's 25 MiB`)
    }
  }
  walk(dir)
  const page = join(dir, 'index.html'), record = join(dir, 'build.json')
  if (!existsSync(page) || !existsSync(record)) throw new Error('a build has index.html and build.json')
  const built = JSON.parse(readFileSync(record, 'utf8'))
  if (built.commit !== commit) throw new Error(`build.json says ${built.commit}, filed as ${commit}`)
  const m = /<script type="application\/json" id="podium">([^<]*)<\/script>/.exec(readFileSync(page, 'utf8'))
  if (!m || JSON.parse(m[1]).commit !== commit) throw new Error('index.html does not carry this commit\'s podium record')
  return built
}

/** Install only the most recently published showroom. Old build bookmarks open it too. */
export async function writeSite(out, builds, audioOptions) {
  const latest = builds.toSorted((a, b) => b.time - a.time)[0]
  if (!latest) throw new Error('no podium builds to publish')
  rmSync(out, { recursive: true, force: true })
  const studio = join(out, STUDIO_PREFIX.slice(1))
  mkdirSync(studio, { recursive: true })
  const newest = join(studio, 'podium')
  cpSync(latest.dir, newest, { recursive: true })
  // Published Podium bundles still carry the original navigation markup. Update the copy we serve.
  const oldLinks = '<a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a>'
  const links = `<a href="${STUDIO_PREFIX}/">Studio</a><a href="${AUDIO_STUDIO}">Audio Studio</a>`
  for (const file of files(newest).filter((path) => /\.(?:js|html)$/.test(path))) {
    const text = readFileSync(file, 'utf8')
    if (text.includes(oldLinks)) writeFileSync(file, text.replaceAll(oldLinks, links))
  }
  copyRadioIcons(studio)
  cpSync(join(newest, 'kit'), join(studio, 'kit'), { recursive: true })
  const kitCss = readdirSync(join(studio, 'kit')).find((f) => /^voxelmorphism-[0-9a-f]{8}\.css$/.test(f))
  if (!kitCss) throw new Error('the newest build has no kit stylesheet')
  const { cars } = JSON.parse(readFileSync(join(newest, 'build.json'), 'utf8'))
  const audio = await assembleAudio(join(out, AUDIO_PREFIX.slice(1)), audioOptions)
  cpSync(join(here, 'finish'), join(studio, 'finish'), { recursive: true })
  copyFileSync(join(repo, 'engine/page/valet/suv-Red.webp'), join(studio, podiumPreview))
  writeFileSync(join(studio, 'index.html'), landingHtml(`./kit/${kitCss}`, { modelCount: cars?.length || 1, cueCount: audio.cues }))
  writeFileSync(join(out, '_headers'), studioHeaders() + audio.headers)
  // The deployment health check reads index.latest and probes the versioned page and build.json.
  // Serve those URLs from the same files. Bookmarks for earlier releases open the current showroom.
  const buildsPath = `${STUDIO_PREFIX}/b`
  const podiumPath = `${STUDIO_PREFIX}/podium/`
  writeFileSync(join(studio, 'index.json'), `${JSON.stringify({ latest: latest.commit })}\n`)
  writeFileSync(join(out, '_redirects'), `${buildsPath}/${latest.commit.slice(0, 12)}/* ${podiumPath}:splat 200\n${buildsPath}/:commit/ ${podiumPath} 302\n${buildsPath}/:commit ${podiumPath} 302\n`)
  writeFileSync(join(studio, '404.html'), `<!doctype html><meta charset="utf-8"><title>Not here</title><style>body{background:#10141a;color:#e8ecf1;font:16px system-ui;padding:40px}</style><p>Nothing here. <a style="color:inherit" href="${STUDIO_PREFIX}/">Voxelwright Studio</a></p>\n`)
  const all = files(out)
  if (all.length > MAX_FILES) throw new Error(`${all.length} files, over the host's ${MAX_FILES}`)
  let bytes = 0
  for (const f of all) {
    const size = statSync(f).size
    if (size > MAX_FILE) throw new Error(`${relative(out, f)} is over the host's 25 MiB limit`)
    bytes += size
  }
  return { commit: latest.commit, files: all.length, bytes }
}

// ── The command line ──

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const flag = (name) => process.argv.includes(`--${name}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim()

async function publish() {
  const cars = all('--car').map((file) => resolve(file))
  const dry = flag('dry-run')
  const commit = run('git', ['rev-parse', 'HEAD'])
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === 'HEAD') throw new Error('HEAD is detached: check out the branch the build belongs to')
  if (!flag('allow-dirty') && run('git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('the checkout has changes: commit them, or pass --allow-dirty (the build would not be its commit)')
  if (!flag('allow-unpushed')) {
    spawnSync('git', ['fetch', '--quiet', 'origin', branch], { cwd: repo, stdio: 'ignore' })
    const remote = spawnSync('git', ['branch', '-r', '--contains', commit], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    if (!remote) throw new Error(`${commit.slice(0, 12)} is not on GitHub yet: push ${branch} first, or pass --allow-unpushed`)
  }
  const tag = tagOf(commit)
  const exists = spawnSync('gh', ['release', 'view', tag], { cwd: repo, stdio: 'ignore' }).status === 0
  if (exists && !flag('replace')) throw new Error(`${tag} is published already: pass --replace to publish this commit again`)

  const work = mkdtempSync(join(tmpdir(), 'vw-studio-'))
  try {
    const out = join(work, 'build')
    const steps = [
      ['node', [join('engine', 'podium', 'build.mjs'), ...cars.flatMap((file) => ['--car', file]), '--out', out, '--commit', commit, '--branch', branch]],
      ['tar', ['-czf', join(work, PACK), '-C', out, '.']],
      ...(exists ? [['gh', ['release', 'delete', tag, '--yes', '--cleanup-tag']]] : []),
      ['gh', ['release', 'create', tag, join(work, PACK), join(out, 'build.json'), '--target', commit, '--prerelease', '--latest=false',
        '--title', `Car Podium ${commit.slice(0, 7)} (${branch})`, '--notes', `The Car Podium as built from ${commit} on ${branch}, for voxels.world/studio. Made by deploy/studio.mjs.`]],
      ...(flag('no-deploy') ? [] : [['gh', ['workflow', 'run', 'studio.yml', '--ref', 'main', '-f', 'target=dev']]]),
    ]
    for (const [cmd, args] of steps) {
      console.log(`${dry ? '[dry-run] ' : ''}${cmd} ${args.join(' ')}`)
      if (dry && cmd !== 'node' && cmd !== 'tar') continue
      const r = spawnSync(cmd, args, { cwd: repo, stdio: 'inherit' })
      if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`)
    }
    if (dry) console.log(`built ${out}; nothing uploaded`)
    else console.log(`published ${tag}${flag('no-deploy') ? '' : '; requested a Studio staging deploy'}`)
  } finally {
    if (!dry) rmSync(work, { recursive: true, force: true })
  }
}

async function assemble() {
  const out = resolve(repo, arg('out', join('deploy', 'dist-studio')))
  const builds = []
  const local = arg('local', null)
  if (local) {
    // A folder of unpacked builds (each with its build.json), for trying the site without GitHub.
    for (const name of readdirSync(resolve(local))) {
      const dir = join(resolve(local), name)
      if (!existsSync(join(dir, 'build.json'))) continue
      const raw = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))
      checkBuild(dir, raw.commit)
      builds.push({ dir, time: publishedTime(raw), commit: raw.commit })
    }
  } else {
    const cache = resolve(arg('cache', join(homedir(), '.cache', 'vw-studio')))
    const release = arg('release', null), expectedDigest = arg('sha256', null)
    if ((release || expectedDigest) && (!isStudioTag(release) || !/^[0-9a-f]{64}$/.test(expectedDigest))) {
      throw new Error('pin both --release studio-<12 hex> and --sha256 <64 hex>')
    }
    const listed = JSON.parse(run('gh', ['release', 'list', '--limit', '1000', '--json', 'tagName,publishedAt,isPrerelease']))
    const tags = listed.filter((r) => r.isPrerelease && (release ? r.tagName === release : isStudioTag(r.tagName)))
      .sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1)).slice(0, 1)
    for (const { tagName, publishedAt } of tags) {
      // Cache the archive, then verify and extract it afresh for each deployment.
      const dir = join(cache, `${tagName}-${Date.parse(publishedAt)}`), unpacked = join(dir, 'build')
      const archive = join(dir, PACK)
      if (!existsSync(archive)) {
        mkdirSync(dir, { recursive: true })
        run('gh', ['release', 'download', tagName, '--pattern', PACK, '--dir', dir])
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(archive)) hash.update(chunk)
      const digest = hash.digest('hex')
      if (expectedDigest && digest !== expectedDigest) throw new Error(`Podium archive SHA-256 does not match the approved ${tagName} build`)
      console.log(`Podium archive ${tagName} SHA-256 ${digest}`)
      rmSync(unpacked, { recursive: true, force: true })
      mkdirSync(unpacked, { recursive: true })
      run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', unpacked])
      const raw = JSON.parse(readFileSync(join(unpacked, 'build.json'), 'utf8'))
      if (tagOf(raw.commit) !== tagName) throw new Error(`${tagName} holds a build of ${raw.commit}`)
      checkBuild(unpacked, raw.commit)
      builds.push({ dir: unpacked, time: publishedTime(raw, publishedAt), commit: raw.commit })
    }
  }
  const made = await writeSite(out, builds, { includeWaveforms: !flag('no-waveforms') })
  console.log(`${relative(process.cwd(), out).split(sep).join('/')}: showroom ${made.commit.slice(0, 12)}, ${made.files} files, ${(made.bytes / 1048576).toFixed(1)} MB`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2]
  try {
    if (what === 'publish') await publish()
    else if (what === 'assemble') await assemble()
    else { console.log('usage: node deploy/studio.mjs publish --car <baked car json> | assemble [--out dir] [--local dir]'); process.exit(what ? 1 : 0) }
  } catch (err) {
    console.error(`studio: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
