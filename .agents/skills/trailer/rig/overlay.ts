// Overlays: the game's own phone notification over a shot, and the pull-back from the picture to a browser tab.
// Each overlay in film.json becomes PNG frames in cut/over-<id>, drawn by Chrome over the frames of cut/picture.mp4:
//   { "id", "from", "to", "show", "title", "body", "button": "Open", "scale": 1, "back": 3408, "tab": "…", "address": "voxels.world", "note": "early alpha" }
// `show` is the film frame the notification comes in on; `back` is the one the pull-back starts on (leave it out for none).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPlaywright } from '../../../../engine/test/kit.mjs'
import type { Browser } from 'playwright'
import { FPS, load, run, type Overlay } from './edit.ts'

const REPO = resolve(fileURLToPath(import.meta.url), '../../../../..')
const data = (file: string, type: string) => `data:${type};base64,${readFileSync(join(REPO, file)).toString('base64')}`

const page = () => `<!doctype html><meta charset=utf8><style>
@font-face{font-family:Plex;src:url('${data('engine/kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2', 'font/woff2')}');font-weight:100 700}
*{box-sizing:border-box;margin:0} html,body{width:1920px;height:1080px;overflow:hidden;background:#0f1013;font-family:Plex}
#wall{position:absolute;inset:-80px;width:2080px;height:1240px;filter:blur(46px) brightness(.34) saturate(.85)}
#win{position:absolute;left:0;top:0;width:1920px;transform-origin:0 0}
#bar{position:absolute;left:0;bottom:100%;width:1920px;height:138px;background:#23252b;border-radius:22px 22px 0 0}
#tab{position:absolute;left:26px;top:14px;height:50px;padding:0 22px 0 16px;display:flex;align-items:center;gap:13px;border-radius:14px 14px 0 0;background:#363941;color:#eceae4;font:500 22px Plex}
#tab img{width:28px;height:28px;border-radius:6px} #tab i{font-style:normal;color:#9a9ca3;margin-left:14px;font-size:24px}
#tool{position:absolute;left:0;right:0;bottom:0;height:74px;background:#363941;display:flex;align-items:center;gap:26px;padding:0 26px}
#tool svg{width:28px;height:28px;stroke:#b9bac0;fill:none;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
#url{flex:1;height:56px;border-radius:28px;background:#1b1d21;display:flex;align-items:center;gap:16px;padding:0 24px;color:#fff;font:500 38px Plex;letter-spacing:.2px}
#url svg{width:23px;height:23px;stroke:#a9abb2}
#view{position:relative;width:1920px;height:1080px;overflow:hidden;background:#000} #view>img{position:absolute;inset:0;width:1920px;height:1080px}
#shade{position:absolute;inset:-138px 0 0 0;border-radius:22px 22px 18px 18px;box-shadow:0 40px 120px rgba(0,0,0,.65),0 0 0 1.5px rgba(255,255,255,.10)}
#toast{position:absolute;top:56px;right:56px;transform-origin:100% 0}
.ph-island{display:flex;align-items:center;gap:26px;padding:24px 34px 24px 30px;border-radius:52px;border:2px solid rgba(255,255,255,.18);background:rgba(23,24,28,.95);color:#f2ece1;box-shadow:0 28px 76px rgba(0,0,0,.5)}
.dot{width:25px;height:25px;border-radius:50%;background:#ff4d3d;box-shadow:0 0 25px #ff4d3d}
.t{font:700 32px/1.2 Plex;white-space:nowrap}.b{font:500 31px/1.25 Plex;color:#d6cdc2;white-space:nowrap;margin-top:4px}
.cta{font:700 24px/1 Plex;text-transform:uppercase;letter-spacing:.06em;padding:13px 21px;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;margin-left:8px}
#note{position:absolute;left:0;right:0;bottom:26px;text-align:center;font:500 30px Plex;color:#e9e4da;letter-spacing:.4px}
</style><img id=wall><div id=win><div id=shade></div><div id=bar><div id=tab><img src="${data('services/deploy/logo-world.png', 'image/png')}"><span id=title></span><i>×</i></div>
<div id=tool><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg><svg viewBox="0 0 24 24" style="opacity:.45"><path d="M9 5l7 7-7 7"/></svg><svg viewBox="0 0 24 24"><path d="M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4"/></svg>
<div id=url><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg><span id=address></span></div></div></div>
<div id=view><img id=shot><div id=toast><div class=ph-island><span class=dot></span><div><div class=t></div><div class=b></div></div><span class=cta></span></div></div></div></div><div id=note></div>
<script>
const $=(q)=>document.querySelector(q), unit=(x)=>Math.min(1,Math.max(0,x)), ease=(x)=>{x=unit(x);return x<.5?4*x*x*x:1-Math.pow(-2*x+2,3)/2}, out=(x)=>1-Math.pow(1-unit(x),4)
window.words=(o)=>{$('.t').textContent=o.title??'';$('.b').textContent=o.body??'';$('.cta').textContent=o.button??'Open';$('#title').textContent=o.tab??'voxels.world — San Francisco';$('#address').textContent=o.address??'voxels.world';$('#note').textContent=o.note??'early alpha'}
window.set=async(src,o)=>{const k=ease(o.back),w=$('#wall'),jobs=[];$('#shot').src=src;jobs.push($('#shot').decode());w.style.display=k>0?'':'none';if(k>0){w.src=src;jobs.push(w.decode())}await Promise.all(jobs)
 const i=out(o.show/.30);$('#toast').style.opacity=unit(i*1.3);$('#toast').style.transform='translateY('+(-34*(1-i))+'px) scale('+(.94+.06*i)*o.scale+')'
 const s=1-.21*k;$('#win').style.transform='translate('+(1920-1920*s)/2+'px,'+k*158+'px) scale('+s+')'
 $('#bar').style.visibility=$('#shade').style.visibility=k>0?'':'hidden';$('#note').style.opacity=ease((o.back-.72)/.45)}
</script>`

/** Seconds since the notification came in and how far the pull-back has come (0 to 1), or below 0 before each. */
interface OverlayFrame { show: number; back: number; scale: number }
/** What the script of `page()` puts on its window. */
type OverlayPage = typeof globalThis & { words(o: Overlay): void; set(src: string, o: OverlayFrame): Promise<void> }

/** How many browsers draw at once: a screenshot is mostly one core's work. */
const HANDS = 4

/** Draws the overlays (or only `id`, or only the film frames in `only`) and answers their folders. */
export async function overlay(dir: string, { id = null, only = null }: { id?: string | null; only?: number[] | null } = {}) {
  const plan = load(dir), cut = join(dir, 'cut'), html = join(cut, 'overlay.html'), made: string[] = []
  writeFileSync(html, page())
  const { chromium }: typeof import('playwright') = await loadPlaywright(), browsers: Browser[] = []
  try {
    const tabs = await Promise.all(Array.from({ length: HANDS }, async () => {
      const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] }); browsers.push(browser)
      const tab = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
      await tab.goto(`file://${html}`); await tab.evaluate(() => document.fonts.ready)
      return tab
    }))
    for (const o of plan.overlays ?? []) {
      if (id && o.id !== id) continue
      const src = join(cut, `under-${o.id}`), dst = join(cut, `over-${o.id}`)
      for (const f of [src, dst]) { rmSync(f, { recursive: true, force: true }); mkdirSync(f, { recursive: true }) }
      run('ffmpeg', ['-v', 'error', '-y', '-i', join(cut, 'picture.mp4'), '-vf', `trim=start_frame=${o.from}:end_frame=${o.to},setpts=PTS-STARTPTS,scale=in_color_matrix=bt709:in_range=tv,format=rgb24`, '-start_number', '0', '-compression_level', '1', join(src, '%05d.png')])
      const frames = Array.from({ length: o.to - o.from }, (_, i) => o.from + i).filter((f) => !only || only.includes(f))
      await Promise.all(tabs.map(async (tab) => {
        await tab.evaluate((w) => (globalThis as OverlayPage).words(w), o)
        for (let f = frames.shift(); f !== undefined; f = frames.shift()) {
          const name = `${String(f - o.from).padStart(5, '0')}.png`
          await tab.evaluate(([s, w]: [string, OverlayFrame]) => (globalThis as OverlayPage).set(s, w), [`file://${src}/${name}`, { show: o.show === undefined ? -1 : (f - o.show) / FPS, back: o.back === undefined ? -1 : (f - o.back) / FPS / 0.95, scale: o.scale ?? 1 }] satisfies [string, OverlayFrame])
          await tab.screenshot({ path: join(dst, name) })
        }
      }))
      rmSync(src, { recursive: true, force: true }); made.push(dst)
    }
  } finally { await Promise.all(browsers.map((b) => b.close())) }
  return made
}
