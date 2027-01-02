// Shared live San Francisco overlay server (#935): serves static SF tiles, far model, street life, and
// assets from a built `--dist` folder (`ENGINE_SF_DIST` or `dist-sf`) while overlaying live TypeScript modules
// (stripped on the fly with mtime caching), `page/core.wasm`, the page itself (#1924), and the characters and weapons
// (#3004) from a target checkout's `engine/` directory. What still comes from the build is in the server's
// `served.dist`, and `report()` says it.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { pageImports } from '../build/page-paths.ts'
import { plain } from '../player/serve.ts'

const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
// (The last are the modules at the engine's root the page shares with the servers: test/sf-overlay-modules.mjs walks
// every import and says which is missing.)
const GAME_ROOT = /^(kits\/(vehicles|characters|combat|open-world)|games\/voxels-world\/(?:src|places\/sf|biomes|catalog))\/[\w/-]+\.(js|ts)$/
const OVERLAY_ROOT = /^(page|runtime|render|make|kit|blocks|probe)\/|^[a-z-]+\.(js|mjs)$|^rules\/[a-z-]+\.(js|mjs|ts)$/
const STATIC_ASSET_TYPES = {
  '.css': () => 'text/css; charset=utf-8',
  '.wav': () => 'audio/wav',
  '.bin': (rel) => (rel.startsWith('page/wheels/') ? 'application/octet-stream' : null),
  '.json': (rel) => (rel.startsWith('page/valet/') || rel === 'page/sound/ai/manifest.json' ? 'application/json' : null),
  '.mp3': (rel) => (rel.startsWith('page/sound/ai/') ? 'audio/mpeg' : null),
  '.woff2': (rel) => (rel.startsWith('kit/fonts/') ? 'font/woff2' : null),
}
// The figures, how they move and the weapons, which a build copies from `sf/characters/` and `sf/weapons/`. A tool or a
// source beside them there is not served.
const PACKS = [
  [/^characters\/[a-z0-9-]+\.(chr|mot)$/, 'application/octet-stream'],
  [/^(characters|weapons)\/manifest\.json$/, 'application/json'],
  [/^weapons\/[A-Za-z0-9_-]+\.glb$/, 'model/gltf-binary'],
]
const packType = (rel) => PACKS.find(([path]) => path.test(rel))?.[1] ?? null
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
const RULES_PATH = /^bay\/rules(?:-[0-9a-f]{64})?\.bin$/
// What a build makes from the checkout's sources: one of these served from `dist` may be older than the checkout.
const CODE = /\.(m?js|ts|wasm|css|html)$/

/** The release a build stands on: its manifest, and `read` for an object of it by its path there. Undefined where the build names none. */
function loadDistRelease(distDir) {
  try {
    const pointerPath = join(distDir, 'sf', 'current.json')
    if (!existsSync(pointerPath)) return undefined
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
    if (!pointer?.manifest) return undefined
    const manifestPath = join(distDir, 'sf', pointer.manifest)
    if (!existsSync(manifestPath)) return undefined
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    return manifest && { manifest, read: (path) => readFileSync(join(dirname(manifestPath), path)) }
  } catch {
    return undefined
  }
}

function injectLiveReloadHtml(html, extraScript = '') {
  const snippet = `<script type="module">
(() => {
  const POSE_KEY = 'vw.livePose';
  const showBadge = (text, bg = 'rgba(18,22,28,0.88)') => {
    let el = document.getElementById('vw-live-badge');
    if (!el) {
      el = document.createElement('div');
      el.id = 'vw-live-badge';
      el.style.cssText = 'position:fixed;top:10px;right:10px;z-index:99999;padding:6px 10px;border-radius:8px;font:600 12px/1.3 system-ui,sans-serif;color:#eef3f8;box-shadow:0 4px 14px rgba(0,0,0,0.35);pointer-events:none;transition:opacity 0.25s ease';
      document.body.appendChild(el);
    }
    el.style.background = bg;
    el.style.opacity = '1';
    el.textContent = text;
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => { el.style.opacity = '0'; }, 2800);
  };
  const savedRaw = sessionStorage.getItem(POSE_KEY);
  if (savedRaw) {
    sessionStorage.removeItem(POSE_KEY);
    try {
      const saved = JSON.parse(savedRaw);
      const restore = () => {
        const e = globalThis.engine;
        if (!e?.pose) { setTimeout(restore, 80); return; }
        if (typeof saved.x === 'number') e.pose.x = saved.x;
        if (typeof saved.y === 'number') e.pose.y = saved.y;
        if (typeof saved.z === 'number') e.pose.z = saved.z;
        if (typeof saved.yaw === 'number') e.pose.yaw = saved.yaw;
        if (typeof saved.pitch === 'number') e.pose.pitch = saved.pitch;
        if (typeof saved.hour === 'number') e.hour = saved.hour;
        if (typeof saved.rain === 'number') e.rain = saved.rain;
        if (typeof saved.fog === 'number') e.fog = saved.fog;
        e.world?.noteTeleport?.();
        showBadge('Live reload restored pose');
      };
      restore();
    } catch {}
  }
  const savePose = () => {
    const e = globalThis.engine;
    if (!e?.pose) return;
    try {
      sessionStorage.setItem(POSE_KEY, JSON.stringify({
        x: e.pose.x, y: e.pose.y, z: e.pose.z, yaw: e.pose.yaw, pitch: e.pose.pitch,
        hour: typeof e.hour === 'number' ? e.hour : null,
        rain: typeof e.rain === 'number' ? e.rain : 0,
        fog: typeof e.fog === 'number' ? e.fog : 0,
      }));
    } catch {}
  };
  let busy = false, queued = null;
  const applyRules = async (msg) => {
    const e = globalThis.engine;
    if (!e?.reloadRules) { savePose(); location.reload(); return; }
    if (busy) { queued = msg; return; }
    busy = true;
    try {
      const res = await e.reloadRules('/__vw-live/rules.bin?v=' + encodeURIComponent(String(msg.version ?? Date.now())));
      const note = msg.note ? ' · ' + msg.note : '';
      showBadge('Rules hot-reloaded · ' + res.houses + ' houses · ' + res.ms + ' ms' + note, 'rgba(18,84,48,0.92)');
    } catch (err) {
      console.error('vw-live reloadRules failed:', err);
      showBadge('Rules reload failed: ' + String(err?.message ?? err), 'rgba(130,28,28,0.94)');
    } finally {
      busy = false;
      if (queued) { const next = queued; queued = null; void applyRules(next); }
    }
  };
  const es = new EventSource('/__vw-live/events');
  es.addEventListener('live', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.kind === 'rules') void applyRules(msg);
      else if (msg.kind === 'wasm' || msg.kind === 'code') {
        showBadge('Reloading (' + msg.kind + ')…', 'rgba(30,64,120,0.92)');
        savePose();
        location.reload();
      }
    } catch {}
  });

  // Live Architect proportion sliders drawer (dev-only, F9 or bottom-right pill, zero page reload).
  const SLIDERS = [
    { key: 'storeyScale', label: 'Storey height', min: 0.75, max: 1.35, step: 0.01, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'groundScale', label: 'Ground height', min: 0.75, max: 1.40, step: 0.01, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'parapetOffsetQ', label: 'Parapet height', min: -16, max: 40, step: 1, def: 0, fmt: (v) => (v >= 0 ? '+' : '') + (v * 2.5).toFixed(0) + ' cm' },
    { key: 'winWScale', label: 'Window width', min: 0.65, max: 1.45, step: 0.01, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'winHScale', label: 'Window height', min: 0.65, max: 1.35, step: 0.01, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'sillOffsetQ', label: 'Window sill', min: -14, max: 18, step: 1, def: 0, fmt: (v) => (v >= 0 ? '+' : '') + (v * 2.5).toFixed(0) + ' cm' },
    { key: 'winTrimScale', label: 'Window trim', min: 0.50, max: 1.80, step: 0.05, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'bayWScale', label: 'Bay width', min: 0.75, max: 1.30, step: 0.01, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'bayOutScale', label: 'Bay depth', min: 0.50, max: 1.60, step: 0.02, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'corniceOutScale', label: 'Cornice overhang', min: 0.40, max: 2.00, step: 0.05, def: 1.0, fmt: (v) => v.toFixed(2) + 'x' },
    { key: 'floorBeltScale', label: 'Floor belt relief', min: 0.0, max: 2.0, step: 0.05, def: 1.0, fmt: (v) => v < 0.05 ? 'off' : v.toFixed(2) + 'x' },
    { key: 'brickWearPct', label: 'Brick wear %', min: -1, max: 80, step: 1, def: -1, fmt: (v) => v < 0 ? 'auto' : Math.round(v) + '%' },
  ];
  const mountArchitect = () => {
    if (!document.body || document.getElementById('vw-architect-root')) return;
    const root = document.createElement('div');
    root.id = 'vw-architect-root';
    root.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:99998;font:500 12px/1.35 system-ui,sans-serif;color:#edf2f7';
    const toggle = document.createElement('button');
    toggle.textContent = 'Architect (F9)';
    toggle.style.cssText = 'cursor:pointer;padding:6px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(16,20,27,0.88);color:#edf2f7;font:600 12px/1.2 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.35)';
    const panel = document.createElement('div');
    panel.style.cssText = 'display:none;width:270px;max-height:76vh;overflow:auto;margin-bottom:8px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);background:rgba(14,18,25,0.92);backdrop-filter:blur(8px);box-shadow:0 8px 28px rgba(0,0,0,0.5)';
    const header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px';
    const title = document.createElement('strong');
    title.textContent = 'Live Proportions';
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:5px';
    const mkBtn = (label, onClick) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'cursor:pointer;padding:3px 7px;border-radius:5px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#edf2f7;font:600 11px/1.2 system-ui,sans-serif';
      b.addEventListener('click', onClick);
      return b;
    };
    const state = Object.fromEntries(SLIDERS.map((s) => [s.key, s.def]));
    const inputs = new Map();
    const labels = new Map();
    let timer = null, inflight = false, dirty = false;
    const pushTuning = async () => {
      const e = globalThis.engine;
      if (!e?.setHouseTuning) return;
      if (inflight) { dirty = true; return; }
      inflight = true;
      try {
        const res = await e.setHouseTuning({ ...state });
        showBadge('Tuned · ' + res.houses + ' houses · ' + res.ms + ' ms', 'rgba(30,72,110,0.9)');
      } catch (err) {
        console.error('setHouseTuning failed:', err);
        showBadge('Tuning error: ' + String(err?.message ?? err), 'rgba(130,28,28,0.94)');
      } finally {
        inflight = false;
        if (dirty) { dirty = false; void pushTuning(); }
      }
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void pushTuning(), 70); };
    const syncDom = () => {
      for (const s of SLIDERS) {
        const inp = inputs.get(s.key), lbl = labels.get(s.key);
        if (inp) inp.value = String(state[s.key]);
        if (lbl) lbl.textContent = s.fmt(state[s.key]);
      }
    };
    btns.append(
      mkBtn('Copy', () => {
        const changed = Object.fromEntries(SLIDERS.filter((s) => Math.abs(state[s.key] - s.def) > 1e-5).map((s) => [s.key, Number(state[s.key].toFixed(3))]));
        const text = JSON.stringify(changed, null, 2);
        navigator.clipboard?.writeText(text).catch(() => {});
        console.log('HouseTuning:', text);
        showBadge('Copied tuning JSON to clipboard');
      }),
      mkBtn('Reset', () => {
        for (const s of SLIDERS) state[s.key] = s.def;
        syncDom();
        void pushTuning();
      }),
    );
    header.append(title, btns);
    panel.append(header);
    for (const s of SLIDERS) {
      const row = document.createElement('div');
      row.style.cssText = 'margin:5px 0';
      const top = document.createElement('div');
      top.style.cssText = 'display:flex;justify-content:space-between;font-size:11px;opacity:0.92;margin-bottom:2px';
      const nameEl = document.createElement('span');
      nameEl.textContent = s.label;
      const valEl = document.createElement('span');
      valEl.style.cssText = 'font-variant-numeric:tabular-nums;color:#93c5fd';
      valEl.textContent = s.fmt(s.def);
      labels.set(s.key, valEl);
      top.append(nameEl, valEl);
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.min = String(s.min); inp.max = String(s.max); inp.step = String(s.step); inp.value = String(s.def);
      inp.style.cssText = 'width:100%;margin:0;accent-color:#60a5fa;cursor:pointer';
      inp.addEventListener('input', () => {
        state[s.key] = Number(inp.value);
        valEl.textContent = s.fmt(state[s.key]);
        schedule();
      });
      inputs.set(s.key, inp);
      row.append(top, inp);
      panel.append(row);
    }
    const flip = () => {
      const show = panel.style.display === 'none';
      panel.style.display = show ? 'block' : 'none';
      if (show && globalThis.engine?.getHouseTuning) {
        Object.assign(state, globalThis.engine.getHouseTuning());
        syncDom();
      }
    };
    toggle.addEventListener('click', flip);
    window.addEventListener('keydown', (e) => { if (e.code === 'F9') { e.preventDefault(); flip(); } });
    // Keep pointer & wheel events inside the panel from driving the game camera.
    for (const ev of ['pointerdown', 'mousedown', 'wheel', 'keydown']) {
      panel.addEventListener(ev, (e) => e.stopPropagation());
    }
    root.append(panel, toggle);
    document.body.appendChild(root);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountArchitect);
  else mountArchitect();
})();
</script>${extraScript ? `\n${extraScript}` : ''}`
  return html.includes('</body>') ? html.replace('</body>', `${snippet}\n</body>`) : `${html}\n${snippet}`
}

function detectCommit(codeDir) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: codeDir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function injectStudioHtml(html, injectStudio) {
  if (!injectStudio) return html
  let snippet = ''
  if (typeof injectStudio === 'string') {
    snippet = injectStudio.trimStart().startsWith('<') ? injectStudio : `<script type="module">${injectStudio}</script>`
  } else {
    const prefix = typeof injectStudio === 'object' && injectStudio.prefix ? injectStudio.prefix : '/__vw-studio/'
    const hash = typeof injectStudio === 'object' && injectStudio.hash ? String(injectStudio.hash) : ''
    snippet = `<script type="module">
(async () => {
  while (!globalThis.engine?.recorder) await new Promise((r) => setTimeout(r, 50))
  const hash = ${JSON.stringify(hash)}
  if (hash) history.replaceState(null, '', location.pathname + location.search + '#' + hash)
  const studio = await import(${JSON.stringify(`${prefix}page/studio/index.ts`)})
  await studio.bootStudio({ engine: globalThis.engine, canvas: document.querySelector('body > canvas') ?? document.querySelector('canvas') })
})().catch((e) => console.error('studio inject failed:', e))
</script>`
  }
  return html.includes('</body>') ? html.replace('</body>', `${snippet}\n</body>`) : `${html}\n${snippet}`
}

/**
 * Serves a built San Francisco folder (`dist`) overlaid with live TypeScript sources, `core.wasm` and
 * `page/index.html` from `code` (`<checkout>/engine`). Fails fast if `code/page/core.wasm` is absent unless
 * `opts.allowMissingWasm` is true, or if the checkout's page no longer takes what the build puts in it.
 * A snapshot with no `page/index.html` gets the build's page, with a warning.
 */
export async function overlay(dist, code, opts = {}) {
  const distDir = resolve(dist)
  const codeDir = resolve(code)
  const indexHtml = join(distDir, 'sf', 'index.html')
  if (!existsSync(indexHtml)) {
    throw new Error(`${distDir} is not a built San Francisco (missing sf/index.html): pass distDir or set ENGINE_SF_DIST`)
  }
  const wasmPath = join(codeDir, 'page', 'core.wasm')
  if (!opts?.allowMissingWasm && !existsSync(wasmPath)) {
    throw new Error(`Missing ${wasmPath}. Build core.wasm in ${codeDir} first: npm --prefix engine run core -- --release`)
  }

  const clients = ['games/voxels-world/places/sf/client', 'games/voxels-world/src/client']
  // Frozen comparisons keep the game and kit sources inside the renderer snapshot.
  const repo = clients.some(client => existsSync(join(codeDir, client + '.ts'))) ? codeDir : join(codeDir, '..')
  const entry = clients.find(client => existsSync(join(repo, client + '.ts'))) ?? 'page/main'
  const commit = detectCommit(codeDir)
  const made = new Map()
  // Dynamic in-memory rules pack (`WRL1` + optional `HSE1` houses + optional `ARC1` traits) for zero-sf-build iteration.
  const liveReloadOn = Boolean(opts?.liveReload)
  let housesPath = opts?.houses ? resolve(opts.houses) : null
  let traitsPath = opts?.traits ? resolve(opts.traits) : null
  // Optional private far-tile overlay (dir with far.json + far/<band>/<x>_<z>.far, or { listing, files } from sf/far/houses.ts).
  let farManifestRel = null, farReleasePrefix = null, farManifestBody = null, farPointerBody = null
  let farOldRelease = null, farNewRelease = null, farFiles = null, farDir = null
  if (opts?.far) {
    let farListing = null
    if (typeof opts.far === 'string') {
      farDir = resolve(opts.far)
      farListing = JSON.parse(readFileSync(join(farDir, 'far.json'), 'utf8'))
    } else if (opts.far && typeof opts.far === 'object' && opts.far.listing) {
      farListing = opts.far.listing
      farFiles = opts.far.files instanceof Map ? opts.far.files : new Map(Object.entries(opts.far.files ?? {}))
    }
    const pointerPath = join(distDir, 'sf', 'current.json')
    if (farListing && existsSync(pointerPath)) {
      const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
      if (pointer?.manifest) {
        farManifestRel = `sf/${pointer.manifest}`
        farReleasePrefix = `${dirname(farManifestRel)}/`
        const manifestPath = join(distDir, farManifestRel)
        if (existsSync(manifestPath)) {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
          farManifestBody = Buffer.from(JSON.stringify({ ...manifest, far: farListing }))
          farOldRelease = pointer.release
          farNewRelease = createHash('sha256').update(farManifestBody).digest('hex')
          farPointerBody = Buffer.from(JSON.stringify({ ...pointer, release: farNewRelease }))
        }
      }
    }
  }
  const distRelease = loadDistRelease(distDir)
  // Lazily load SF rules packers only when live rules/reload is requested so frozen snapshots without `engine/sf/` still load cleanly.
  const rulesTools = (housesPath || traitsPath || liveReloadOn)
    ? { ...(await import('../sf/houses.ts')), ...(await import('../sf/place-rules.ts')) }
    : null
  const wrl1Base = rulesTools ? rulesTools.placeRulesBin(distRelease?.manifest.levels?.[0]?.tiles) : null
  // Without other houses, the ones the release holds stay where they are (#2844).
  const ownRules = rulesTools && distRelease ? rulesTools.releaseRules(distRelease.manifest, distRelease.read) : wrl1Base
  let rulesCache = null
  const statKey = (p) => {
    if (!p) return 'none'
    try { const s = statSync(p); return `${p}:${s.ino}:${s.ctimeMs}:${s.mtimeMs}:${s.size}` } catch { return `${p}:missing` }
  }
  const buildLiveRules = (force = false, houses = housesPath, traits = traitsPath) => {
    if (!rulesTools) return { key: 'disabled', bytes: Buffer.alloc(0), houses: 0, ms: 0 }
    const key = `${statKey(houses)}|${statKey(traits)}|${statKey(wasmPath)}`
    if (!force && rulesCache?.key === key) return rulesCache
    const t0 = performance.now()
    try {
      const section = houses ? rulesTools.readHouseSection(houses, wasmPath, wrl1Base) : null
      const ordered = section && rulesTools.hasShopOrder(section)
      if (rulesCache?.ordered && houses === housesPath && !ordered) {
        throw new Error('missing HSU1 on re-bake, switch house files to remove the order')
      }
      const bytes = Buffer.concat([...(section ? [wrl1Base, section] : [ownRules]), traits && rulesTools.readBuildingTraits(traits)].filter(Boolean))
      rulesCache = { key, bytes, ordered, houses: section?.readUInt32LE(4) ?? 0, ms: Math.round(performance.now() - t0) }
      return rulesCache
    } catch (err) {
      // Reads can keep serving the last accepted pack. A reload must never announce it as new.
      if (force || !rulesCache) throw err
      console.warn(`sf-overlay: live rules pack failed (${err.message}), keeping last good pack`)
      return rulesCache
    }
  }
  const setRulesFiles = ({ houses, traits } = {}) => {
    const nextHouses = houses === undefined ? housesPath : houses ? resolve(houses) : null
    const nextTraits = traits === undefined ? traitsPath : traits ? resolve(traits) : null
    const packed = buildLiveRules(true, nextHouses, nextTraits)
    housesPath = nextHouses
    traitsPath = nextTraits
    return packed
  }
  // Refuse a broken initial file before opening a port.
  if (housesPath || traitsPath) buildLiveRules()
  const hasLiveRules = () => Boolean(housesPath || traitsPath || liveReloadOn)

  // SSE live-reload hub (`/__vw-live/events`) + control endpoints.
  const sseClients = new Set()
  let liveVersion = 0
  const notify = (kind, note = '') => {
    liveVersion++
    const payload = `event: live\ndata: ${JSON.stringify({ kind, version: liveVersion, ts: Date.now(), note })}\n\n`
    for (const res of sseClients) {
      try { res.write(payload) } catch { sseClients.delete(res) }
    }
    return liveVersion
  }
  const heartbeat = liveReloadOn ? setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n') } catch { sseClients.delete(res) }
    }
  }, 20_000) : null
  heartbeat?.unref?.()

  const readJsonBody = (req) => new Promise((resolveBody, rejectBody) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolveBody({})
      try { resolveBody(JSON.parse(raw)) } catch (e) { rejectBody(e) }
    })
    req.on('error', rejectBody)
  })
  const source = (rel) => {
    if (rel === 'page/core.wasm') {
      return existsSync(wasmPath) ? { file: wasmPath, type: 'application/wasm', strip: false, rewrite: false } : null
    }
    const pack = packType(rel)
    if (pack) {
      const file = join(codeDir, 'sf', rel)
      return isFile(file) ? { file, type: pack, strip: false, rewrite: false } : null
    }
    const base = GAME_ROOT.test(rel) ? repo : codeDir
    const ext = extname(rel)
    if (ext === '.js') {
      for (const candidate of ['.ts', '.mjs', '.js']) {
        const file = join(base, rel.replace(/\.js$/, candidate))
        if (existsSync(file) && statSync(file).isFile()) {
          return { file, type: 'text/javascript; charset=utf-8', strip: candidate === '.ts', rewrite: true }
        }
      }
      return null
    }
    if (ext === '.ts' || ext === '.mjs') {
      const file = join(base, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        return { file, type: 'text/javascript; charset=utf-8', strip: ext === '.ts', rewrite: true }
      }
      return null
    }
    const staticType = STATIC_ASSET_TYPES[ext]?.(rel) ?? null
    if (staticType) {
      const file = join(base, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        return { file, type: staticType, strip: false, rewrite: false }
      }
    }
    return null
  }

  const template = join(codeDir, 'page', 'index.html')
  const sfPlaceFile = join(repo, 'games', 'voxels-world', 'places', 'sf', 'place.json')
  const checkoutPlace = () => (existsSync(sfPlaceFile) ? JSON.parse(readFileSync(sfPlaceFile, 'utf8')) : null)
  // Settled once: a template removed during a run is an error, not a return to the build's page. A frozen renderer
  // snapshot (bay/building_judge.py) copies no .html and not the assembly, so the assembly is loaded only with one.
  const assembly = existsSync(template) ? await import('../sf/page-html.ts') : null
  // (The roster too: such a snapshot does not have it.)
  const roster = assembly ? await import('../page/sf-resident-roster.ts') : null
  const charactersDir = join(codeDir, 'sf', 'characters')
  /** Says in the realm's record which characters the checkout ships, as sf/build.ts does: a build from before them says none. */
  const markCharacters = (realm) => {
    const packed = roster.sfPackedRoster(JSON.parse(readFileSync(join(charactersDir, 'manifest.json'), 'utf8')))
    const hasPack = (slug) => isFile(join(charactersDir, `${slug}.chr`))
    realm.residentSkins = roster.sfResidentRosterComplete(packed.residents.filter(hasPack)) || packed.specialists.some(hasPack)
    if (hasPack(roster.SF_PLAYER_SKIN)) realm.playerAvatar = roster.SF_PLAYER_SKIN
    // The build's own pack is served where the checkout has none; with neither, the page would ask for a missing one.
    else if (!existsSync(join(distDir, 'characters', `${roster.SF_PLAYER_SKIN}.chr`))) delete realm.playerAvatar
  }
  // The far tiles landmarks ship with the page are the checkout's too, or one rebuilt here is still the build's from afar.
  let far = []
  if (assembly && existsSync(join(codeDir, 'sf', 'landmarks', 'far.json'))) {
    try { far = (await import('../sf/far/own.ts')).ownFar() } catch (error) { console.warn(`sf-overlay: landmarks from afar are the build's own (${error.message})`) }
  }
  const ownFiles = new Map(far.map((f) => [`bay/${f.entry.file}`, f.bytes]))
  if (assembly) {
    const landmarksBr = join(codeDir, 'sf', 'landmarks', 'landmarks.bin.br')
    if (existsSync(landmarksBr)) {
      ownFiles.set('bay/landmarks.bin', brotliDecompressSync(readFileSync(landmarksBr)))
    }
  }
  /** Where the last page served got each of its parts. */
  let index = null
  const sfIndex = () => {
    // Other rules than the release's are a trial, and the page is told so: it refuses them otherwise (page/bay/packs.ts).
    const trial = (html) => (housesPath || traitsPath ? html.replace('"pinned":{', '"pinned":{"trial":1,') : html)
    const built = trial(readFileSync(indexHtml, 'utf8'))
    const manifest = checkoutPlace()
    if (!assembly) {
      index = { template: 'dist', realm: 'dist', loader: 'dist', placeManifest: built.includes('id="place-manifest"') || !manifest ? 'dist' : 'code' }
      let html = built.replace(/\.\.\/(?:assets\/main-[^"]+|page\/main|games\/voxels-world\/(?:src|places\/sf)\/client)\.js/g, `../${entry}.js`)
      if (index.placeManifest === 'code') {
        const place = `<script type="application/json" id="place-manifest">${JSON.stringify(manifest).replace(/</g, '\\u003c')}</script>\n`
        const realmTag = '<script type="application/json" id="realm">'
        html = html.includes(realmTag) ? html.replace(realmTag, () => `${place}${realmTag}`) : html.replace('</head>', () => `${place}</head>`)
      }
      return html
    }
    const parts = assembly.sfPageParts(built)
    if (farNewRelease && parts.realmJson) {
      const realm = JSON.parse(parts.realmJson)
      if (realm.pinned?.release === farOldRelease) realm.pinned.release = farNewRelease
      if (realm.packs) { delete realm.packs.far0; delete realm.packs.far1; delete realm.packs.landing }
      parts.realmJson = assembly.scriptJson(realm)
    }
    const place = manifest ? assembly.placeManifestTag(manifest) : ''
    index = { template: 'code', realm: parts.realmJson === null ? 'none' : 'dist', loader: parts.loader ? 'dist' : 'none', placeManifest: place ? 'code' : parts.placeManifest ? 'dist' : 'none' }
    if (far.length && parts.realmJson) {
      const realm = JSON.parse(parts.realmJson)
      if (realm.bay) parts.realmJson = assembly.scriptJson({ ...realm, bay: { ...realm.bay, far: far.map((f) => f.entry) } })
    }
    if (parts.realmJson && isFile(join(charactersDir, 'manifest.json'))) {
      const realm = JSON.parse(parts.realmJson)
      markCharacters(realm)
      parts.realmJson = assembly.scriptJson(realm)
    }
    // The build asks early for its own hashed core; the page served here loads the checkout's.
    if (existsSync(wasmPath)) parts.preloads = parts.preloads.replace(/\.\.\/assets\/core-[0-9a-f]+\.wasm/, '../page/core.wasm')
    return assembly.assembleSfPage(readFileSync(template, 'utf8'), { ...parts, placeManifest: place || parts.placeManifest, mainScriptHref: `../${entry}.js` })
  }
  // Once before serving, so a page that cannot be made stops the run here and not in a browser.
  sfIndex()
  if (index.template === 'dist') console.warn(`sf-overlay: no ${template}; sf/index.html is the build's own, with its HTML and inline CSS (${indexHtml})`)
  else if (index.realm === 'dist' && index.loader === 'none') console.warn(`sf-overlay: no loader found in ${indexHtml}: has the build's page changed shape? (sf/page-html.ts)`)

  const served = { code: new Set(), dist: new Set() }
  const fromDist = (rel) => {
    if (served.dist.has(rel)) return
    const file = join(distDir, rel)
    if (rel.includes('..') || !existsSync(file) || !statSync(file).isFile()) return
    served.dist.add(rel)
    if (CODE.test(rel)) console.warn(`sf-overlay: ${rel} is served from ${distDir}, not ${codeDir}`)
  }
  const report = () => {
    const stale = [...served.dist].filter((rel) => CODE.test(rel)).sort()
    const parts = Object.entries(index).map(([part, from]) => `${part} from ${from}`).join(', ')
    return `sf-overlay: ${served.code.size} paths from ${codeDir}, ${served.dist.size} from ${distDir}; sf/index.html: ${parts}; code from the build: ${stale.join(' ') || 'none'}`
  }

  const site = await plain(distDir, '127.0.0.1', opts?.port ?? 0, {
    extra: (req, res) => {
      if (opts?.extraHandler?.(req, res)) return true
      let rel
      // An address that cannot be read, as with a broken `%`, is the static server's 404.
      try { rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '') } catch { return false }
      if (rel === '__vw-live/events' && liveReloadOn) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'Connection': 'keep-alive',
        })
        res.write(`event: ready\ndata: ${JSON.stringify({ version: liveVersion })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return true
      }
      if (rel === '__vw-live/rules.bin' && hasLiveRules()) {
        const packed = buildLiveRules()
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': packed.bytes.length })
        res.end(packed.bytes)
        return true
      }
      if (rel === '__vw-live/status' && hasLiveRules()) {
        const packed = buildLiveRules()
        const body = Buffer.from(JSON.stringify({
          dist: distDir, code: codeDir, houses: housesPath, traits: traitsPath,
          rulesBytes: packed.bytes.length, housesCount: packed.houses, version: liveVersion, clients: sseClients.size,
        }))
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length })
        res.end(body)
        return true
      }
      if (rel === '__vw-live/reload-rules' && req.method === 'POST' && hasLiveRules()) {
        void readJsonBody(req).then((body) => {
          const packed = buildLiveRules(true)
          const version = notify('rules', body?.note ?? '')
          const out = Buffer.from(JSON.stringify({ ok: true, version, houses: packed.houses, bytes: packed.bytes.length, ms: packed.ms }))
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': out.length })
          res.end(out)
        }).catch((err) => {
          const out = Buffer.from(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length })
          res.end(out)
        })
        return true
      }
      if (rel === '__vw-live/reload-page' && req.method === 'POST' && liveReloadOn) {
        void readJsonBody(req).then((body) => {
          const version = notify(body?.kind === 'wasm' ? 'wasm' : 'code', body?.note ?? '')
          const out = Buffer.from(JSON.stringify({ ok: true, version }))
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': out.length })
          res.end(out)
        }).catch((err) => {
          const out = Buffer.from(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length })
          res.end(out)
        })
        return true
      }
      if (rel === '__vw-live/set-files' && req.method === 'POST' && hasLiveRules()) {
        void readJsonBody(req).then((body) => {
          const packed = setRulesFiles(body)
          const version = notify('rules', body?.note ?? 'files updated')
          const out = Buffer.from(JSON.stringify({ ok: true, version, houses: packed.houses, bytes: packed.bytes.length, ms: packed.ms, housesPath, traitsPath }))
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': out.length })
          res.end(out)
        }).catch((err) => {
          const out = Buffer.from(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length })
          res.end(out)
        })
        return true
      }
      if (!live(rel, res)) {
        // Counted when the static server answers with it, not before: it refuses types it does not know.
        const writeHead = res.writeHead
        res.writeHead = (status, ...rest) => {
          if (status < 400) fromDist(rel)
          return writeHead.call(res, status, ...rest)
        }
        return false
      }
      // (A snapshot's page is the build's, though it is rewritten here.)
      if (rel === 'sf/index.html' && index.template === 'dist') served.dist.add(rel)
      else served.code.add(rel)
      return true
    },
  })
  /** Answers `rel` from the checkout; false leaves it to the build's folder. */
  function live(rel, res) {
    const placeMatch = /^places\/([a-z0-9][a-z0-9-]{0,63})\/place\.json$/.exec(rel)
    if (placeMatch) {
      const placeFile = join(repo, 'games', 'voxels-world', 'places', placeMatch[1], 'place.json')
      if (!existsSync(placeFile)) return false
      const body = readFileSync(placeFile)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length })
      res.end(body)
      return true
    }
    if (farPointerBody && rel === 'sf/current.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': farPointerBody.length })
      res.end(farPointerBody)
      return true
    }
    if (farManifestBody && farManifestRel && rel === farManifestRel) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': farManifestBody.length })
      res.end(farManifestBody)
      return true
    }
    if (farManifestBody && farReleasePrefix && rel.startsWith(farReleasePrefix)) {
      const subRel = rel.slice(farReleasePrefix.length)
      if (!subRel.includes('..') && subRel.startsWith('far/')) {
        let body = farFiles?.get(subRel) ?? null
        if (!body && farDir) {
          const onDisk = join(farDir, subRel)
          if (existsSync(onDisk) && statSync(onDisk).isFile()) body = readFileSync(onDisk)
        }
        if (body) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': body.length })
          res.end(body)
          return true
        }
      }
    }
    if (RULES_PATH.test(rel) && (housesPath || traitsPath)) {
      const packed = buildLiveRules()
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': packed.bytes.length })
      res.end(packed.bytes)
      return true
    }
    if (ownFiles.has(rel)) {
      const bytes = ownFiles.get(rel)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': bytes.length })
      res.end(bytes)
      return true
    }
    if (rel === 'sf/index.html') {
      let status = 200, type = 'text/html; charset=utf-8', html
      try {
        html = sfIndex()
        if (opts?.injectStudio) html = injectStudioHtml(html, opts.injectStudio)
        if (liveReloadOn) html = injectLiveReloadHtml(html, opts?.liveClientExtra ?? '')
      } catch (error) {
        console.error('sf-overlay:', error)
        status = 500; type = 'text/plain; charset=utf-8'; html = String(error)
      }
      const body = Buffer.from(html)
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': body.length })
      res.end(body)
      return true
    }
    if (rel.includes('..') || (!OVERLAY_ROOT.test(rel) && !GAME_ROOT.test(rel) && !packType(rel))) return false
    const s = source(rel)
    if (!s) return false
    if (s.rewrite) {
      const at = statSync(s.file).mtimeMs
      let body = made.get(s.file)
      if (!body || body.at !== at) {
        const raw = readFileSync(s.file, 'utf8')
        const bytes = Buffer.from(pageImports(s.strip ? stripTypeScriptTypes(raw) : raw).replace(NAMED, '$1$2$3.js'))
        body = { at, bytes }
        made.set(s.file, body)
      }
      res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-store', 'Content-Length': body.bytes.length })
      res.end(body.bytes)
      return true
    }
    const bytes = readFileSync(s.file)
    res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-store', 'Content-Length': bytes.length })
    res.end(bytes)
    return true
  }

  const baseStop = site.stop
  const stop = () => {
    if (heartbeat) clearInterval(heartbeat)
    for (const res of sseClients) { try { res.end() } catch {} }
    sseClients.clear()
    return baseStop()
  }

  return {
    ...site,
    stop,
    port: Number(new URL(site.url).port),
    dist: distDir,
    code: codeDir,
    commit,
    served,
    report,
    notify,
    rebuildRules: () => buildLiveRules(true),
    setRulesFiles,
  }
}
