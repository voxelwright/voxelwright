// A private 3384 x 1289 desktop at 164.9 Hz that nobody sees, for test/play-gate.mjs `--profile owner` (#2272): a
// headless sway of its own, with its own Wayland and IPC sockets in a folder of its own, so the desktop someone is
// working on is never drawn on or read. Headless Chrome runs on a 60 Hz clock of its own whatever it is told.
//
// Two things make the output's refresh real to Chrome. `screen165-present.c` is preloaded: it says the interval a
// headless output leaves at 0, and keeps the output's frame timer on a fixed 164.9 Hz grid. And sway is run from a copy: /usr/bin/sway has the file capability cap_sys_nice, and
// the dynamic loader ignores LD_PRELOAD for a binary with capabilities.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser } from 'playwright'

export const SCREEN = Object.freeze({ width: 3384, height: 1289, hz: 164.9, periodMs: 6.064281 })

const found = (name) => (process.env.PATH ?? '').split(':').map((d) => join(d, name)).find((p) => existsSync(p)) ?? null

/** The GPU to draw on: the NVIDIA card's render node where there is one, else the first. */
function renderNode() {
  if (!existsSync('/sys/class/drm')) return null
  const nodes = readdirSync('/sys/class/drm').filter((n) => /^renderD\d+$/.test(n)).sort()
  const vendor = (n) => { try { return readFileSync(`/sys/class/drm/${n}/device/vendor`, 'utf8').trim() } catch { return '' } }
  const pick = nodes.find((n) => vendor(n) === '0x10de') ?? nodes[0]
  return pick ? `/dev/dri/${pick}` : null
}

/** Why this machine cannot show a 165 Hz display, or null. */
export function screen165Missing() {
  if (process.platform !== 'linux') return `a private 165 Hz display needs Linux (this is ${process.platform})`
  if (!process.env.XDG_RUNTIME_DIR) return 'XDG_RUNTIME_DIR is not set, so a private display has nowhere to put its socket'
  for (const name of ['sway', 'gcc', 'setpriv', 'env']) if (!found(name)) return `\`${name}\` is not installed`
  if (!renderNode()) return 'no GPU render node under /dev/dri'
  return null
}

/**
 * Starts the display. Returns `{ env, args, executablePath, socket, stop }` for a headed Chrome on it. It is stopped
 * by `stop()`, when this process exits or is signalled, and by the kernel if this process is killed outright.
 */
export async function startScreen165() {
  const missing = screen165Missing()
  if (missing) throw new Error(missing)
  mkdirSync(join(homedir(), '.cache'), { recursive: true })
  const dir = mkdtempSync(join(homedir(), '.cache', 'vw-165-'))
  let child: ChildProcess | null = null, stopped = false
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }, handlers: Record<string, () => void> = {}
  const stop = () => {
    if (stopped) return
    stopped = true
    process.off('exit', stop)
    for (const [name, handler] of Object.entries(handlers)) process.off(name, handler)
    if (child?.pid) {
      // `child` is guarded above and `kill` runs synchronously here before `child` can change.
      const kill = (sig: NodeJS.Signals) => { try { process.kill(-child!.pid!, sig); return true } catch { return false } }
      kill('SIGTERM')
      // (Waited for here, without the event loop: this also runs as the process exits.)
      const nap = new Int32Array(new SharedArrayBuffer(4))
      for (let i = 0; i < 20 && existsSync(`/proc/${child.pid}/cmdline`) && readFileSync(`/proc/${child.pid}/cmdline`, 'utf8'); i++) Atomics.wait(nap, 0, 0, 50)
      kill('SIGKILL')
    }
    rmSync(dir, { recursive: true, force: true })
  }
  process.on('exit', stop)
  for (const [name, code] of Object.entries(signals)) { handlers[name] = () => { stop(); process.exit(code) }; process.on(name, handlers[name]) }
  try {
    const shim = join(dir, 'present.so'), sway = join(dir, 'sway')
    const source = join(dirname(fileURLToPath(import.meta.url)), 'screen165-present.c')
    const built = spawnSync('gcc', ['-shared', '-fPIC', '-O2', `-DREFRESH_NS=${Math.round(SCREEN.periodMs * 1e6)}u`, '-o', shim, source, '-ldl'], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`gcc could not build ${source}: ${built.stderr || built.error}`)
    // screen165Missing() already threw if `sway` or a DRM render node was missing.
    copyFileSync(found('sway')!, sway)
    chmodSync(sway, 0o755)
    const said = join(dir, 'socket'), config = join(dir, 'config'), log = join(dir, 'sway.log')
    writeFileSync(config, [
      `output HEADLESS-1 mode --custom ${SCREEN.width}x${SCREEN.height}@${SCREEN.hz}Hz`,
      'default_border none', 'default_floating_border none', 'xwayland disable', 'seat seat0 hide_cursor 1000',
      'for_window [app_id=".*"] fullscreen enable',
      // sway says its own socket's name itself, so no other compositor that starts meanwhile is mistaken for it.
      `exec printf %s "$WAYLAND_DISPLAY" > ${said}`, '',
    ].join('\n'))
    const node = renderNode()!
    const env = { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '', SWAYSOCK: join(dir, 'ipc'), HYPRLAND_INSTANCE_SIGNATURE: '' }
    const out = openSync(log, 'w')
    child = spawn('setpriv', ['--pdeathsig', 'KILL', '--', 'env', `LD_PRELOAD=${shim}`, sway, '--unsupported-gpu', '-c', config], {
      detached: true, stdio: ['ignore', out, out],
      env: { ...env, WLR_BACKENDS: 'headless', WLR_LIBINPUT_NO_DEVICES: '1', WLR_RENDERER: 'gles2', WLR_RENDER_DRM_DEVICE: node, WLR_SCENE_DISABLE_DIRECT_SCANOUT: '1' },
    })
    child.unref()
    let socket = ''
    for (let i = 0; i < 50 && !socket; i++) {
      await new Promise((r) => setTimeout(r, 200))
      if (existsSync(said)) socket = readFileSync(said, 'utf8').trim()
    }
    // Never the desktop someone is working on.
    if (!socket || socket === 'wayland-1' || socket === process.env.WAYLAND_DISPLAY) throw new Error(`the private display did not start (socket "${socket}"): ${readFileSync(log, 'utf8').split('\n').slice(-6).join(' | ')}`)
    return {
      socket, stop,
      env: { ...env, WAYLAND_DISPLAY: socket, XDG_SESSION_TYPE: 'wayland' },
      executablePath: found('google-chrome-stable'),
      args: ['--ozone-platform=wayland', `--render-node-override=${node}`, '--start-fullscreen', '--enable-unsafe-webgpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    }
  } catch (error) {
    stop()
    throw error
  }
}

/**
 * The display's refresh as a page sees it: a blank page's animation frames for `ms` after `settleMs`, their median gap
 * and its window. A browser just started can read slow for a moment: the gate asks a few times before it gives up.
 */
export async function measureRefresh(browser: Browser, { ms = 2500, settleMs = 1500 } = {}) {
  const context = await browser.newContext({ viewport: null })
  try {
    const page = await context.newPage()
    await page.waitForTimeout(settleMs)
    return await page.evaluate((ms) => new Promise((done) => {
      const gaps: number[] = [], began = performance.now()
      let last = 0
      const tick = (t: number) => {
        if (last) gaps.push(t - last)
        last = t
        document.body.style.background = gaps.length % 2 ? '#111' : '#222'
        if (performance.now() - began < ms) requestAnimationFrame(tick)
        else { gaps.sort((a, b) => a - b); done({ medianMs: gaps[gaps.length >> 1] ?? 0, frames: gaps.length, window: [innerWidth, innerHeight] }) }
      }
      requestAnimationFrame(tick)
    }), ms)
  } finally {
    await context.close()
  }
}
