// Unit & integration test for deploy/yt-egg-server/server.py using zero-dependency stubs for yt-dlp, ffmpeg, and ffprobe.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const work = mkdtempSync(join(tmpdir(), 'vw-yt-egg-test-'))
const cacheDir = join(work, 'cache')
const stubYtDlp = join(work, 'yt-dlp')
const stubFfprobe = join(work, 'ffprobe')
const stubFfmpeg = join(work, 'ffmpeg')

// Minimal deterministic MP4 payload with valid ftyp box (> 1024 bytes so Range tests work cleanly).
writeFileSync(
  stubYtDlp,
  `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if "--version" in args:
    print("2026.11.23-stub")
    sys.exit(0)
url = args[-1]
vid = url.split("v=")[-1]
if vid == "LIVE1234567":
    print("[download] Video does not pass filter (!is_live & duration <= 900), skipping ..")
    sys.exit(0)
if vid == "429RATE1234":
    print("ERROR: Sign in to confirm you're not a bot", file=sys.stderr)
    sys.exit(1)
out_idx = args.index("-o") + 1
out_tpl = args[out_idx]
mp4 = out_tpl.replace("%(ext)s", "mp4")
info = out_tpl.replace("%(ext)s", "info.json")
with open(mp4, "wb") as f:
    f.write(b"\\x00\\x00\\x00\\x18ftypisom\\x00\\x00\\x02\\x00isommp41" + b"\\x00" * 2048)
with open(info, "w", encoding="utf-8") as f:
    json.dump({"id": vid, "title": f"Skyline Test — 東京 {vid}", "duration": 1.0}, f)
`,
)
writeFileSync(
  stubFfprobe,
  `#!/usr/bin/env python3
import json
print(json.dumps({
    "streams": [
        {"codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p", "width": 256, "height": 144},
        {"codec_type": "audio", "codec_name": "aac"},
    ],
    "format": {"duration": "1.0"},
}))
`,
)
writeFileSync(
  stubFfmpeg,
  `#!/usr/bin/env python3
import shutil, sys
args = sys.argv[1:]
src = args[args.index("-i") + 1]
dst = args[-1]
shutil.copyfile(src, dst)
`,
)
chmodSync(stubYtDlp, 0o755)
chmodSync(stubFfprobe, 0o755)
chmodSync(stubFfmpeg, 0o755)

const port = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const addr = probe.address()
    const chosen = typeof addr === 'object' && addr ? addr.port : 0
    probe.close(() => resolve(chosen))
  })
})
const base = `http://127.0.0.1:${port}`
const serverPath = join(import.meta.dirname, 'server.py')

const proc = spawn('python3', [serverPath], {
  env: {
    ...process.env,
    YT_EGG_HOST: '127.0.0.1',
    YT_EGG_PORT: String(port),
    YT_EGG_CACHE_DIR: cacheDir,
    YT_EGG_YTDLP: stubYtDlp,
    YT_EGG_FFMPEG: stubFfmpeg,
    YT_EGG_FFPROBE: stubFfprobe,
    YT_EGG_RATE_LIMIT: '3',
    YT_EGG_RATE_WINDOW: '60',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let logs = ''
proc.stdout.on('data', (d) => { logs += d.toString() })
proc.stderr.on('data', (d) => { logs += d.toString() })

async function stopServer() {
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise((resolve) => proc.once('exit', resolve))
    try { proc.kill('SIGTERM') } catch { /* already gone */ }
    let killTimer = null
    await Promise.race([
      exited,
      new Promise((resolve) => {
        killTimer = setTimeout(() => {
          try { proc.kill('SIGKILL') } catch { /* already gone */ }
          resolve()
        }, 2000)
        killTimer.unref()
      }),
    ])
    if (killTimer) clearTimeout(killTimer)
  }
  proc.stdout.destroy()
  proc.stderr.destroy()
}

async function waitUp() {
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw Error(`server exited early (${proc.exitCode ?? proc.signalCode}):\n${logs}`)
    }
    try {
      const r = await fetch(`${base}/health`, { headers: { Connection: 'close' } })
      if (r.ok) return await r.json()
      await r.body?.cancel()
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw Error(`server did not start:\n${logs}`)
}

try {
  const health = await waitUp()
  assert.equal(health.ok, true)
  assert.equal(health.ytdlp, '2026.11.23-stub')

  // CORS preflight
  const opt = await fetch(`${base}/video/dQw4w9WgXcQ.mp4`, { method: 'OPTIONS', headers: { Connection: 'close' } })
  assert.equal(opt.status, 204)
  assert.equal(opt.headers.get('access-control-allow-origin'), '*')
  await opt.body?.cancel()

  // Invalid path / ID rejected with 400
  const bad = await fetch(`${base}/video/not-an-id.mp4`, { headers: { Connection: 'close' } })
  assert.equal(bad.status, 400)
  await bad.body?.cancel()

  // Live / over-duration rejected with 422
  const live = await fetch(`${base}/video/LIVE1234567.mp4`, { headers: { Connection: 'close' } })
  assert.equal(live.status, 422)
  assert.equal((await live.json()).error, 'live_or_too_long')

  // Upstream bot block returns 503
  const bot = await fetch(`${base}/video/429RATE1234.mp4`, { headers: { Connection: 'close' } })
  assert.equal(bot.status, 503)
  await bot.body?.cancel()

  // Valid video returns faststart MP4 + UTF-8 URL-encoded title + CORS expose headers
  const ok = await fetch(`${base}/video/dQw4w9WgXcQ.mp4`, { headers: { Connection: 'close' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'video/mp4')
  assert.equal(ok.headers.get('access-control-allow-origin'), '*')
  assert.equal(ok.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(decodeURIComponent(ok.headers.get('x-vw-title') || ''), 'Skyline Test — 東京 dQw4w9WgXcQ')
  const buf = Buffer.from(await ok.arrayBuffer())
  assert.ok(buf.length > 1000, `expected MP4 bytes, got ${buf.length}`)
  assert.ok(buf.subarray(0, 16).includes(Buffer.from('ftyp')), 'valid MP4 ftyp header')

  // Range request on cached file returns 206 Partial Content (does not consume rate limit)
  const partial = await fetch(`${base}/video/dQw4w9WgXcQ.mp4`, { headers: { Range: 'bytes=0-63', Connection: 'close' } })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-range'), `bytes 0-63/${buf.length}`)
  assert.equal((await partial.arrayBuffer()).byteLength, 64)

  // Rate limit triggers on 4th uncached video (limit=3: LIVE1234567, 429RATE1234, dQw4w9WgXcQ used 3)
  const rl = await fetch(`${base}/video/FtutLA63Cp8.mp4`, { headers: { Connection: 'close' } })
  assert.equal(rl.status, 429)
  await rl.body?.cancel()

  // Cached video STILL serves even when uncached rate limit is reached
  const cachedStillOk = await fetch(`${base}/video/dQw4w9WgXcQ.mp4`, { method: 'HEAD', headers: { Connection: 'close' } })
  assert.equal(cachedStillOk.status, 200)
  await cachedStillOk.body?.cancel()

  console.log('deploy/yt-egg-server/server.test.mjs: all checks passed')
} finally {
  await stopServer()
  rmSync(work, { recursive: true, force: true })
}
