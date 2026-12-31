import { clockFace } from '../../engine/page/hw-ui/clock.ts'
import * as hardware from '../../engine/kit/src/core/hardware-theme.js'
import { bindHardwareRange } from '../../engine/kit/src/core/hardware-controls.ts'
import { auditionSwitchSound } from '../../engine/kit/src/core/sound.ts'
import { FINISH_SLUGS, PAINT_FAMILIES, paintPicker } from '../../engine/page/paint.ts'
import { needleAt, needleStep, n2oOffset } from '../../engine/page/tachometer.ts'
import type { HwBuild } from '../../engine/page/hw-ui/theme.ts'
import type { HardwareRange } from '../../engine/kit/src/core/hardware-controls.ts'
import type { HardwarePresets } from './finish-controls.ts'
import type { MountOptions, StudioWindow } from './studio-navigation.ts'

const studioLite = 'vw.studioLite'
const studioMuted = 'vw.studioMuted'
const setBoolean = (element: Element, name: string, value: boolean) => element.setAttribute(name, String(value))
const isOn = (element: Element, name: string) => element.getAttribute(name) === 'true'
const clean = (value: string) => value.toLowerCase().normalize('NFKD').trim()
export function matchesComponent(text: string, query: string): boolean {
  const haystack = clean(text)
  return clean(query).split(/\s+/).every((word) => haystack.includes(word))
}

/** The bench's shared WebGPU pass (ui-kit-gpu.ts). */
export interface WorkbenchGpu { setTheme(build: HwBuild): void; draw(): void; destroy(): void }
export interface WorkbenchOptions extends Partial<Pick<MountOptions, 'signal'>> {
  /** Gives null where the browser cannot draw it. `failed` is called if the pass stops later. */
  openGpu: (canvas: HTMLCanvasElement, failed: () => void) => Promise<WorkbenchGpu | null>
  /** The Hub's street map, mounted in the minimap specimen. */
  mountMap: (doc: Document, win: StudioWindow, signal?: AbortSignal) => unknown
  playSound?: (switchSound: string) => unknown
  bindRange?: (input: HTMLInputElement) => HardwareRange
}

export function mountWorkbench(doc: Document, win: StudioWindow, { signal, openGpu, mountMap, playSound = auditionSwitchSound, bindRange = bindHardwareRange }: WorkbenchOptions): void {
  const body = doc.body
  // uiKitHtml (ui-kit-page.ts) draws every part that is asked for by itself here.
  const find = <E extends Element = HTMLElement>(selector: string) => body.querySelector<E>(selector)!
  const all = <E extends Element = HTMLElement>(selector: string) => [...body.querySelectorAll<E>(selector)]
  const listen = <E extends Event = Event>(target: EventTarget, event: string, handler: (event: E) => void) => target.addEventListener(event, handler as EventListener, { signal })
  const read = (key: string) => { try { return win.localStorage.getItem(key) === '1' } catch { return false } }
  const save = (key: string, on: boolean) => { try { win.localStorage.setItem(key, on ? '1' : '0') } catch { /* use this visit */ } }
  const preview = win.matchMedia('(max-width: 720px)')
  const motion = win.matchMedia('(prefers-reduced-motion: reduce)')
  const buildRoots = [body, ...all('[data-vx-surface="hardware"]')]
  const selectors = all<HTMLSelectElement>('[data-ui-theme]')
  const light = find<HTMLInputElement>('[data-light]')
  const ranges = all<HTMLInputElement>('.vx-craft-range > input').map(bindRange)
  const savedBuild = (): HwBuild => {
    try { return hardware.loadHardwareBuild(win.localStorage) as HwBuild } catch { return hardware.resolveHardwareBuild() as HwBuild }
  }
  const presetFor = (build: HwBuild) => Object.keys(hardware.HARDWARE_PRESETS).find(id => Object.entries((hardware.HARDWARE_PRESETS as HardwarePresets)[id].build)
    .every(([key, value]) => value === build[key as keyof HwBuild])) ?? ''
  let build = savedBuild(), preset = presetFor(build), previewing = false
  let audioOn = Boolean(win.AudioContext || win.webkitAudioContext) && !read(studioMuted)
  let activeGpu: WorkbenchGpu | null = null, gpuWanted = Boolean(win.navigator.gpu) && !read(studioLite), opening = false
  let frame = 0, last = 0, refreshUntil = 0

  const animation = all<HTMLInputElement>('[data-animate]')
  const search = find<HTMLInputElement>('[data-search]')
  const gpu = find<HTMLButtonElement>('[data-gpu]')
  const audio = find<HTMLButtonElement>('[data-audio]')
  const cards = all('[data-card]')
  const categories = all('[data-category-filter]')
  const views = all('[data-view]')
  const viewMenu = find<HTMLSelectElement>('[data-workbench-view]')
  const panels = all('[data-panel]')
  const city = find('.ui-city')
  const throttle = find<HTMLInputElement>('[data-throttle]')
  const tach = find('[data-tach]')
  // The dial is drawn whole by tachometer.ts and ui-kit-page.ts.
  const needle = tach.querySelector<SVGElement>('.dh-needle')!
  const crown = tach.querySelector('.dh-n2o')!
  const gear = tach.querySelector<HTMLElement>('.dh-gear')!
  const speed = tach.querySelector<HTMLElement>('.dh-spd')!
  const time = find<HTMLInputElement>('[data-time]'), offset = find<HTMLInputElement>('[data-offset]'), roller = find<HTMLInputElement>('[data-roller]')
  const health = find('.ui-health'), segments = [...health.children], stars = all('[data-star]')
  const lights = find<HTMLInputElement>('[data-headlamps]')
  function instrumentDigits(el: HTMLElement, value: string) {
    if (el.textContent === value && el.hasAttribute('data-segmented')) return
    el.textContent = value
    // Neutral has no seven-segment glyph. Leave it to the text layer.
    if (value === 'N') { el.removeAttribute('data-segmented'); return }
    el.style.setProperty('--clock-digits', clockFace(value, '#ffe6b5'))
    el.setAttribute('data-segmented', '')
  }
  const actions = new Map<string, HTMLElement>()
  let view = 'components', category: string | undefined = 'all', mobileChoice: boolean | null = null, demoStart: number | null = null, drive = false, target = .36
  let position = needleAt(target), boost = .8, held: string | null = null, sweepUntil = 0, wanted = 3
  let healthLevel = 8, animatedStep = -1

  // A key click is cosmetic: if the browser cannot play it, the control still works and nothing is reported.
  const dropFailedCue = () => {}
  function cue() { if (audioOn) Promise.resolve(playSound(build.switchSound)).catch(dropFailedCue) }
  function schedule(ms = 350) {
    if (signal?.aborted) return
    refreshUntil = Math.max(refreshUntil, win.performance.now() + ms)
    if (!frame) frame = win.requestAnimationFrame(draw)
  }
  function showBuild() {
    for (const root of buildRoots) hardware.applyHardwareBuild(root, build)
    for (const select of selectors) select.value = preset
    for (const button of all('[data-quick-build]')) setBoolean(button, 'aria-pressed', button.dataset.quickBuild === preset)
    for (const token of all('[data-token]')) token.textContent = String(build[token.dataset.token as keyof HwBuild])
    light.value = String(Math.round(build.lightingBrightness * 100))
    light.setAttribute('aria-valuetext', light.value + '%')
    for (const range of ranges) range.sync()
    activeGpu?.setTheme(build)
    schedule()
  }
  for (const select of selectors) listen(select, 'change', () => previewBuild(select.value))
  for (const button of all('[data-quick-build]')) listen(button, 'click', () => previewBuild(button.dataset.quickBuild!))
  function previewBuild(id: string) {
    const choice = (hardware.HARDWARE_PRESETS as HardwarePresets)[id]
    if (!choice) return
    preset = id
    previewing = true
    build = hardware.resolveHardwareBuild(choice.build) as HwBuild
    showBuild()
    cue()
  }
  listen(light, 'input', () => {
    previewing = true
    build = hardware.resolveHardwareBuild({ ...build, lightingBrightness: light.valueAsNumber / 100 }) as HwBuild
    showBuild()
  })
  listen(win, 'storage', (event: StorageEvent) => {
    if (previewing || (event.key !== hardware.HARDWARE_BUILD_KEY && event.key !== null)) return
    build = savedBuild()
    preset = presetFor(build)
    showBuild()
  })

  function showView(next: string) {
    view = next
    viewMenu.value = next
    for (const button of views) setBoolean(button, 'aria-pressed', button.dataset.view === next)
    for (const panel of panels) panel.hidden = panel.dataset.panel !== next
    filter()
  }
  // Keep the live instruments and their bindings when the compact view
  // combines the dial and strips. Search can still show either separately.
  const dial = find('[data-card="tachometer"] .ui-specimen')
  const strips = find('[data-card="telemetry"] .ui-specimen')
  const telemetry = find('.ui-telemetry')
  function filter() {
    const query = search.value
    if (telemetry && telemetry.parentElement !== strips) strips.append(telemetry)
    let visible = 0
    for (const card of cards) {
      const section = card.dataset.category
      const inCategory = category === section || (category === 'all' && (section !== 'overlays' || query.trim()))
      card.hidden = !inCategory || !matchesComponent(card.textContent + ' ' + card.dataset.keywords, query)
      if (!card.hidden) visible++
    }
    if (body.dataset.preview === 'mobile' && dial && strips && telemetry &&
        !dial.closest('article')!.hidden && !strips.closest('article')!.hidden) {
      dial.append(telemetry)
      strips.closest('article')!.hidden = true
    }
    find('[data-empty]').hidden = view !== 'components' || visible !== 0
    schedule()
  }
  function showMode() {
    const mobile = mobileChoice ?? preview.matches
    body.dataset.preview = mobile ? 'mobile' : 'desktop'
    // The desktop tool groups sit directly on the mat. On the phone
    // they share a second faceplate immediately under the header.
    find('.ui-tools').setAttribute('data-vx-hw', preview.matches ? 'panel' : 'none')
    for (const plate of all('.ui-header > *, .ui-card > *')) plate.toggleAttribute('data-vx-mounted', !preview.matches)
    for (const button of all('[data-mode]')) setBoolean(button, 'aria-pressed', button.dataset.mode === body.dataset.preview)
    for (const lamp of all('[data-mode-lamp]')) {
      const on = lamp.dataset.modeLamp === body.dataset.preview
      lamp.toggleAttribute('data-on', on)
      lamp.setAttribute('data-vx-led', on ? 'on' : 'off')
    }
    find<HTMLInputElement>('[data-mobile-mode]').checked = mobile
    filter()
  }
  for (const button of categories) listen(button, 'click', () => {
    category = button.dataset.categoryFilter
    for (const peer of categories) setBoolean(peer, 'aria-pressed', peer === button)
    showView('components')
  })
  listen(viewMenu, 'change', () => {
    showView(viewMenu.value)
    win.scrollTo(0, 0)
  })
  for (const button of views) listen(button, 'click', () => {
    showView(button.dataset.view!)
    win.scrollTo(0, 0)
  })
  for (const button of all('[data-mode]')) listen(button, 'click', () => {
    mobileChoice = button.dataset.mode === 'mobile'
    showMode()
  })
  listen(find('[data-mobile-mode]'), 'click', () => {
    mobileChoice = body.dataset.preview !== 'mobile'
    showMode()
  })
  listen(preview, 'change', () => {
    // The narrow layout has no category list, so a category picked on a wide screen must not keep filtering there.
    if (preview.matches && category !== 'all') {
      category = 'all'
      for (const peer of categories) setBoolean(peer, 'aria-pressed', peer.dataset.categoryFilter === 'all')
      filter()
    }
    if (!preview.matches && view !== 'components') showView('components')
    showMode()
  })
  listen(search, 'input', () => showView('components'))

  function setHealth(value: number) {
    healthLevel = value
    health.setAttribute('aria-valuenow', String(value))
    segments.forEach((item, i) => item.setAttribute('data-vx-led', i < value ? 'on' : 'off'))
  }
  function setWanted(value: number) {
    wanted = value
    for (const button of stars) setBoolean(button, 'aria-pressed', +button.dataset.star! <= value)
  }
  function showTime() {
    const minutes = (time.valueAsNumber + offset.valueAsNumber + 1440) % 1440
    const readout = find('[data-time-readout]')
    const value = [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':')
    instrumentDigits(readout, value)
    city.style.setProperty('--scene-light', String(.65 + .35 * Math.max(0, Math.sin(Math.PI * (minutes - 360) / 840))))
  }
  for (const input of [time, offset]) listen(input, 'input', showTime)
  listen(roller, 'wheel', (event: WheelEvent) => {
    if (doc.activeElement !== roller || event.ctrlKey) return
    event.preventDefault()
    if (event.deltaY > 0) roller.stepUp()
    else if (event.deltaY < 0) roller.stepDown()
    roller.dispatchEvent(new Event('input', { bubbles: true }))
  })
  for (const button of stars) listen(button, 'click', () => setWanted(wanted === +button.dataset.star! ? 0 : +button.dataset.star!))
  for (const input of [throttle, roller]) listen(input, 'input', () => {
    if (input === throttle) target = throttle.valueAsNumber / 100
    else city.style.setProperty('--scene-scroll', String(roller.valueAsNumber / 100))
    schedule()
  })

  for (const button of [find('[data-radio]'), find('[data-monitor]')]) {
    listen(button, 'click', () => setBoolean(button, 'aria-pressed', !isOn(button, 'aria-pressed')))
  }
  listen(lights, 'change', () => city.toggleAttribute('data-headlamps-on', lights.checked))
  const start = find('[data-start]'), exit = find('[data-drive-out]')
  function setRevs(value: number) {
    throttle.value = String(value)
    for (const range of ranges) range.sync()
    target = value / 100
    schedule(560)
  }
  function runSweep() { sweepUntil = win.performance.now() + 1500; schedule(2000) }
  actions.set('p', start)
  actions.set('Escape', exit)
  listen(start, 'click', () => { drive = true; setRevs(36); runSweep() })
  listen(exit, 'click', () => { drive = false; sweepUntil = 0; demoStart = null; syncAnimation(); setRevs(0) })
  // A key's target is an element, or the window or document, which have neither of the two that are asked for.
  listen(win, 'keydown', (event: KeyboardEvent & { target: Partial<HTMLElement> }) => {
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
    if (key === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      showView('components')
      search.focus()
      search.select()
      return
    }
    if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.target.isContentEditable || event.target.closest?.('input, button, a, select, textarea, dialog[open]')) return
    const button = actions.get(key)
    if (button && !button.closest('[hidden]')) {
      event.preventDefault()
      button.click()
    }
  })

  const menu = find<HTMLDialogElement>('[data-demo-menu]')
  listen(find('[data-open-menu]'), 'click', () => menu.showModal())
  listen(find('[data-sweep]'), 'click', () => { showView('components'); runSweep() })
  function syncAnimation() {
    for (const input of animation) input.checked = demoStart !== null
    city.toggleAttribute('data-demo', demoStart !== null)
    if (demoStart === null) {
      animatedStep = -1
      body.removeAttribute('data-animation-step')
      setHealth(healthLevel)
      setWanted(wanted)
    }
  }
  for (const button of animation) listen(button, 'click', () => {
    demoStart = demoStart === null ? win.performance.now() : null
    syncAnimation()
    schedule()
  })
  listen(motion, 'change', () => schedule())
  function touch(id: string | null) {
    for (const button of touchButtons) button.setAttribute('data-vx-press', button.dataset.touch === id ? '1' : '0')
    held = id
    if (id) city.dataset.activeTouch = id
    else delete city.dataset.activeTouch
    schedule(560)
  }
  const touchButtons = all('[data-touch]')
  for (const button of touchButtons) {
    const id = button.dataset.touch!
    listen(button, 'pointerdown', (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) return
      button.setPointerCapture(event.pointerId)
      touch(id)
    })
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'keyup', 'blur']) {
      listen(button, event, () => { if (held === id) touch(null) })
    }
    listen(button, 'keydown', (event: KeyboardEvent) => { if (event.key === ' ' || event.key === 'Enter') touch(id) })
    listen(button, 'click', () => {
      if (id === 'boost') { boost = Math.max(0, boost - .17); if (!drive) setRevs(72) }
      if (id === 'gas') setRevs(Math.min(100, throttle.valueAsNumber + 12))
      if (id === 'brake') setRevs(Math.max(0, throttle.valueAsNumber - 25))
      if (id === 'drift') { setWanted((wanted + 1) % 6); setHealth(healthLevel > 0 ? healthLevel - 1 : 10) }
      if (id === 'left' || id === 'right') city.style.setProperty('--scene-pan', id === 'left' ? '-6%' : '6%')
      schedule()
    })
  }
  const paintCard = find('[data-card="paint"]')
  const chips = [...paintCard.querySelectorAll<HTMLElement>('.paint-swatch')]
  function paintFinish(finish: number | null) {
    // No finish finds no slug, as any number not listed does.
    for (const chip of chips) chip.dataset.vxPaintFinish = FINISH_SLUGS[finish as number] ?? 'gloss'
  }
  const paint = paintPicker(paintCard, 'workbench', change => {
    if (change.finish !== undefined) paintFinish(change.finish)
    schedule()
  })
  paint.set({ colour: PAINT_FAMILIES[0].shades[0][1], finish: 4 })
  paintFinish(paint.finish)

  listen(audio, 'click', () => {
    audioOn = !audioOn
    setBoolean(audio, 'aria-pressed', audioOn)
    save(studioMuted, !audioOn)
  })
  audio.disabled = !Boolean(win.AudioContext || win.webkitAudioContext)
  setBoolean(audio, 'aria-pressed', audioOn)
  function stopGpu() {
    activeGpu?.destroy()
    activeGpu = null
    setBoolean(gpu, 'aria-pressed', false)
    doc.documentElement.setAttribute('data-vx-plain', '')
  }
  async function updateGpu() {
    if (!gpuWanted || opening || activeGpu) return
    opening = true
    gpu.disabled = true
    try {
      const instance = await openGpu(find<HTMLCanvasElement>('[data-workbench-gpu]'), () => {
        if (signal?.aborted) return
        stopGpu()
        gpuWanted = false
        gpu.disabled = false
        gpu.title = 'WebGPU stopped. Click to retry.'
      })
      if (signal?.aborted || !gpuWanted) { instance?.destroy(); return }
      if (!instance) { gpuWanted = false; gpu.title = 'WebGPU unavailable. CSS Lite is active.'; return }
      activeGpu = instance
      activeGpu.setTheme(build)
      gpu.title = 'Switch to CSS Lite'
      setBoolean(gpu, 'aria-pressed', true)
      doc.documentElement.removeAttribute('data-vx-plain')
      schedule()
    } catch {
      gpuWanted = false
      gpu.title = 'WebGPU unavailable. CSS Lite is active.'
    } finally {
      opening = false
      gpu.disabled = false
    }
  }
  listen(gpu, 'click', () => {
    gpuWanted = !gpuWanted
    save(studioLite, !gpuWanted)
    if (gpuWanted) void updateGpu()
    else { stopGpu(); gpu.title = 'Switch to WebGPU' }
  })
  gpu.disabled = !win.navigator.gpu
  if (gpu.disabled) gpu.title = 'WebGPU unavailable. CSS Lite is active.'
  for (const event of ['pointerdown', 'pointerup', 'pointercancel', 'keydown', 'keyup', 'input', 'focusin', 'focusout', 'change', 'scroll']) {
    body.addEventListener(event, () => schedule(320), { capture: true, passive: true, signal })
  }
  // The light on a hovered key is drawn, so a resting page needs a frame to show it.
  for (const event of ['pointerover', 'pointerout']) {
    body.addEventListener(event, (e) => { if ((e.target as Element).closest('.vx-craft-key, .vx-hw-key')) schedule(320) }, { passive: true, signal })
  }
  // a toggle's words click its input too: the cue is for the input, once
  listen(body, 'click', (event) => { if ((event.target as Element).closest('button, a, input[type="checkbox"]')) cue() })
  listen(win, 'scroll', () => schedule(50))
  listen(win, 'resize', () => schedule())

  function draw(now: number) {
    frame = 0
    const dt = last ? (now - last) / 1000 : 0
    last = now
    let rpm = target, charge = boost
    if (demoStart !== null || now < sweepUntil) {
      const phase = demoStart !== null ? (now - demoStart) / 1000 : (1500 - sweepUntil + now) / 300
      rpm = .1 + .88 * (1 - Math.cos(phase * 1.4)) * .5
      charge = .55 + .4 * Math.sin(phase * 1.1)
      if (demoStart !== null) {
        const step = Math.floor(phase * 2) % 6
        if (step !== animatedStep) {
          animatedStep = step
          body.dataset.animationStep = String(step)
          segments.forEach((item, i) => item.setAttribute('data-vx-led', i < 5 + step ? 'on' : 'off'))
          for (const star of stars) setBoolean(star, 'aria-pressed', +star.dataset.star! <= step)
        }
      }
    } else if (held === 'boost' || held === 'gas') rpm = .92
    else if (held === 'brake') rpm = .08
    position = needleStep(position, rpm, dt, motion.matches)
    needle.style.transform = `rotate(${position.deg.toFixed(2)}deg)`
    crown.setAttribute('stroke-dashoffset', String(n2oOffset(charge)))
    const kmh = Math.round(rpm * 205), gearAt = kmh ? Math.min(6, 1 + Math.floor(kmh / 32)) : 'N'
    instrumentDigits(speed, String(kmh))
    instrumentDigits(gear, String(gearAt))
    activeGpu?.draw()
    if (now < refreshUntil || demoStart !== null || held || (activeGpu && build.lightingMode === 'spectrum' && !motion.matches)) frame = win.requestAnimationFrame(draw)
    else last = 0
  }

  signal?.addEventListener('abort', () => {
    if (frame) win.cancelAnimationFrame(frame)
    for (const range of ranges) range.dispose()
    stopGpu()
  }, { once: true })
  showBuild()
  showMode()
  showView(view)
  showTime()
  void updateGpu()
  mountMap(doc, win, signal)
}
