// The Car Podium's controls for a visitor (studio.voxelwright.world, page/podium.ts): the car, the camera, the scene and
// its lights. The workshop's tools (bake, mask
// patching, pick and provenance, shader views, raw status) stay in the local Studio (studio/workbench-ext.ts).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { hexToLinearRgb, linearRgbToHex, type AssetWorkbench, type StudioLightPresetId } from './workbench.ts'
import { STUDIO_LIGHT_PRESETS } from './workbench-lights.ts'
import { WORKBENCH_KNOB_SPECS } from './workbench-knobs.ts'
import type { UpscaleMode, UpscalePreset } from './taa.ts'
import type { PodiumCamera } from './podium-camera.ts'
import type { PodiumGraphics, PodiumRecord } from './podium.ts'
// The paint picker and its finishes are the game's too (a garage's respray, #711): one owner, paint.ts.
import { hexToPaint, paintPicker, paintPickerHtml } from './paint.ts'

/** The camera presets a visitor is offered (the adapter has more, for the workshop), with their names. */
const CAMERAS: readonly (readonly [string, string])[] = [
  ['three-quarter', 'Corner'], ['front', 'Front'], ['rear', 'Rear'], ['side', 'Side'], ['top', 'Top'],
  ['close', 'Close'], ['close-wheel', 'Wheel'], ['close-badge-front', 'Badge'], ['seat', 'Driver’s seat'],
]
const KNOBS: Record<string, string> = {
  exposure: 'Exposure', sunIntensity: 'Sun', ambientScale: 'Ambient', tubeIntensity: 'Tubes', pointIntensity: 'Lamps',
  paintRoughScale: 'Paint roughness', clearcoatStrength: 'Clearcoat', metallicScale: 'Metal flake', fresnelGain: 'Edge sheen',
  envReflectGain: 'Reflections', podiumReflGain: 'Floor reflection',
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** The published scene picker uses the IDE’s values, labels and order. */
export const podiumSceneOptions = () => STUDIO_LIGHT_PRESETS.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('')
const title = (s: string) => s.replace(/(^|[-_ ])(\w)/g, (_, sep: string, c: string) => `${sep ? ' ' : ''}${c.toUpperCase()}`)

const STYLE = /* css */ `
/* The panel has its own space so it never covers the inspected car. */
html:has(#podium-panel) { view-transition-name: none; }
body:has(#podium-panel) > canvas:first-of-type { view-transition-name: podium-stage; }
::view-transition { pointer-events: none; }
::view-transition-old(podium-stage), ::view-transition-new(podium-stage) { animation-duration: 150ms; }
body:has(#podium-panel) { background: #131921; }
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { width: calc(100vw - var(--podium-rail, 352px)); }
}
@media (max-width: 640px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { height: calc(100dvh - var(--podium-shelf, 62px)); }
}
#podium-panel { position: fixed; z-index: 7; right: max(16px, env(safe-area-inset-right)); top: max(16px, env(safe-area-inset-top)); bottom: max(16px, env(safe-area-inset-bottom));
  inline-size: min(calc(var(--vx) * 84), calc(100vw - 32px)); box-sizing: border-box; display: flex; flex-direction: column; gap: calc(var(--vx) * 2);
  padding: calc(var(--vx) * 4) calc(var(--vx) * 4) calc(var(--vx) * 3); font: 400 14px/1.4 var(--vx-font); color: var(--vx-ink); pointer-events: auto; overflow: clip; } /* clip: focus and scrollIntoView cannot scroll the header away */
#podium-name { position: fixed; z-index: 6; left: max(14px, env(safe-area-inset-left)); bottom: max(16px, env(safe-area-inset-bottom)); margin: 0;
  font: 500 12px/1.4 var(--vx-font); letter-spacing: .04em; color: #eff2fa; background: rgb(8 12 18 / 72%); padding: 2px 6px; border-radius: 3px; pointer-events: none; }
#podium-gear { position: fixed; z-index: 7; right: max(16px, env(safe-area-inset-right)); top: max(16px, env(safe-area-inset-top)); }
#podium-gear, #podium-panel .fold { --vx: 3px; min-inline-size: 44px; min-block-size: 44px; }
#podium-gear[hidden], #podium-panel[hidden] { display: none; }
#podium-gear:focus-visible, #podium-panel .fold:focus-visible { outline: 2px solid var(--vx-ink); outline-offset: 2px; }
#podium-panel header { display: flex; align-items: center; gap: calc(var(--vx) * 2); }
#podium-panel header h1 { flex: 1; margin: 0; font: 600 15px/1.1 var(--vx-font); letter-spacing: 0.06em; text-transform: uppercase; }
#podium-panel .scroll { flex: 1 1 auto; min-block-size: 0; overflow-y: auto; overflow-x: clip; margin-inline: calc(var(--vx) * -2); padding-inline: calc(var(--vx) * 2); display: grid; gap: calc(var(--vx) * 2); align-content: start; }
#podium-panel details { border-top: 1px solid color-mix(in srgb, var(--vx-ink) 14%, transparent); padding-block: calc(var(--vx) * 2); }
#podium-panel summary { cursor: pointer; font: 600 12px/1 var(--vx-font); letter-spacing: 0.08em; text-transform: uppercase; color: var(--vx-ink-quiet); padding-block: calc(var(--vx) * 1.5); list-style-position: inside; }
#podium-panel details > div { display: grid; gap: calc(var(--vx) * 2.5); padding-block: calc(var(--vx) * 2) calc(var(--vx) * 1); }
#podium-panel .vx-toggle-group { inline-size: 100%; }
#podium-panel .grid2 { grid-auto-flow: row !important; grid-template-columns: 1fr 1fr; }
#podium-panel .grid3 { grid-auto-flow: row !important; grid-template-columns: 1fr 1fr 1fr; }
#podium-panel .vx-toggle-group > label { padding-inline: calc(var(--vx) * 2); white-space: nowrap; }
#podium-panel .keys { display: flex; flex-wrap: wrap; gap: calc(var(--vx) * 2); }
#podium-panel .keys > .vx-button { flex: 1 1 28%; justify-content: center; min-inline-size: 0; white-space: nowrap; }
#podium-panel .note { margin: 0; font-size: 12px; color: var(--vx-ink-quiet); }
#podium-panel .row { display: flex; align-items: center; gap: calc(var(--vx) * 2); }
#podium-panel .row > .grow { flex: 1; min-inline-size: 0; }
#podium-panel .fader { display: grid; gap: 2px; }
#podium-panel .fader > span:first-child { display: flex; justify-content: space-between; font-size: 12px; color: var(--vx-ink-quiet); }
#podium-panel .fader output { font: 400 12px/1 var(--vx-mono); color: var(--vx-ink); font-variant-numeric: tabular-nums; }
#podium-panel .vx-slider { inline-size: 100%; }
#podium-panel input[type="color"] { inline-size: 40px; block-size: 30px; padding: 0; border: 2px solid color-mix(in srgb, var(--vx-ink) 30%, transparent); border-radius: 3px; background: none; cursor: pointer; }
#podium-panel .light { display: grid; grid-template-columns: auto auto 1fr; align-items: center; gap: 4px calc(var(--vx) * 2); }
#podium-panel .light .name { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#podium-panel .light .vx-slider { grid-column: 1 / -1; }
#podium-panel label:has(> .vx-select) { display: grid; gap: 12px; min-inline-size: 0; }
#podium-panel label > .vx-select { justify-self: start; max-inline-size: 100%; }
#podium-panel .paint-name { padding-inline-end: 10px; }
#podium-panel footer { display: flex; gap: calc(var(--vx) * 3); font-size: 12px; }
#podium-panel footer a { color: var(--vx-link, var(--vx-ink)); }
@media (max-width: 640px) {
  #podium-panel { top: auto; left: max(10px, env(safe-area-inset-left)); right: max(10px, env(safe-area-inset-right)); bottom: max(10px, env(safe-area-inset-bottom)); inline-size: auto; max-block-size: 58vh; }
  #podium-gear { right: max(10px, env(safe-area-inset-right)); top: auto; bottom: max(10px, env(safe-area-inset-bottom)); }
}
`

/** Puts the podium's controls on the page and keeps them in step with the workbench. */
export function mountPodium(wb: AssetWorkbench, record: PodiumRecord, graphics: PodiumGraphics, camera: PodiumCamera, choose: (car: string) => void): { root: HTMLElement } {
  const style = document.createElement('style')
  style.textContent = STYLE
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)
  document.documentElement.dataset.vxLook = 'lit'
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) document.documentElement.setAttribute('data-vx-plain', '')

  const root = document.createElement('aside')
  root.id = 'podium-panel'
  root.className = 'vx-card'
  root.hidden = true
  const gear = document.createElement('button')
  gear.id = 'podium-gear'
  gear.type = 'button'
  gear.className = 'vx-button'
  gear.dataset.vxIcon = 'gear'
  gear.dataset.vxIconOnly = ''
  gear.title = 'Podium settings'
  gear.setAttribute('aria-label', gear.title)
  gear.setAttribute('aria-controls', root.id)
  gear.setAttribute('aria-expanded', 'false')
  root.setAttribute('aria-label', 'Car Podium')
  root.innerHTML = /* html */ `
    <header>
      <h1>${esc(record.carName)}</h1>
      <button class="vx-button fold" type="button" title="Close podium settings" aria-label="Close podium settings">×</button>
    </header>
    <div class="scroll">
      <details open><summary>Scene</summary><div>
        <span class="vx-select"><select class="scenes" aria-label="Scene">
          ${podiumSceneOptions()}
          <option value="custom" disabled>Custom lights</option>
        </select></span>
        <p class="note scene-note"></p>
      </div></details>
      <details open><summary>Car</summary><div>
        ${record.cars && record.cars.length > 1 ? `<label>Model <span class="vx-select"><select class="model">
          ${record.cars.map((model) => `<option value="${esc(model.car)}"${model.car === record.car ? ' selected' : ''}${model.unavailable ? ' disabled' : ''}>${esc(model.carName)}${model.unavailable ? ' (unavailable)' : ''}</option>`).join('')}
        </select></span></label>` : ''}
        <div class="vx-toggle-group grid3 variants" role="radiogroup" aria-label="Variant"></div>
        ${paintPickerHtml({ name: 'podium' })}
        <label class="vx-toggle"><input type="checkbox" role="switch" class="lamps"><span class="vx-switch"></span>Lamps</label>
      </div></details>
      <details open><summary>Camera</summary><div>
        <div class="keys cameras"></div>
        <label class="vx-toggle"><input type="checkbox" role="switch" class="free-camera"><span class="vx-switch"></span>Free camera</label>
        <p class="note camera-note">Move the mouse, drag, or use A/D to orbit. Scroll or pinch to zoom.</p>
      </div></details>
      <details><summary>Graphics</summary><div class="graphics">
        <label>Graphics quality <span class="vx-select"><select class="quality">${graphics.presets.map((p) => `<option value="${p}">${esc(title(p))}</option>`).join('')}</select></span></label>
        <label>Upscaling <span class="vx-select"><select class="upscale">${graphics.upscaler.modes.map((m) => `<option value="${m}">${{ tsr: 'TSR', easu: 'Spatial', off: 'Off' }[m]}</option>`).join('')}</select></span></label>
        <label>Resolution preset <span class="vx-select"><select class="scale-preset">${graphics.upscaler.presets.filter((p) => !p.auto).map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('')}<option value="auto" disabled>Dynamic</option><option value="custom" disabled>Custom</option></select></span></label>
      </div></details>
      <details><summary>Lights</summary><div class="lights-box">
        <div class="faders rig"></div>
        <div class="lights"></div>
      </div></details>
      <details><summary>Sun &amp; room</summary><div class="faders sky"></div></details>
      <details><summary>Paint &amp; brightness</summary><div>
        <div class="faders knobs"></div>
        <button class="vx-button knobs-reset" type="button">Reset</button>
      </div></details>
    </div>
    <footer><a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a></footer>
  `
  const caption = document.createElement('p')
  caption.id = 'podium-name'
  caption.textContent = record.carName
  document.body.append(caption, gear, root)
  const fitStage = () => {
    if (root.hidden) return
    const panel = root.getBoundingClientRect()
    document.documentElement.style.setProperty('--podium-rail', `${Math.ceil(innerWidth - panel.left + 8)}px`)
    document.documentElement.style.setProperty('--podium-shelf', `${Math.ceil(innerHeight - panel.top + 6)}px`)
  }
  new ResizeObserver(fitStage).observe(root)
  addEventListener('resize', fitStage)
  fitStage()
  const $ = <T extends Element>(sel: string) => root.querySelector(sel) as T

  type Kit = { adopt(root?: Element): void; release(root?: Element): void; refresh(el: Element): void }
  let kit: Kit | null = null
  const adopt = (node: Element) => { kit?.adopt(node) }

  const close = $<HTMLButtonElement>('.fold')
  const showControls = (open: boolean) => {
    root.hidden = !open
    caption.hidden = open
    gear.hidden = open
    gear.setAttribute('aria-expanded', String(open))
    fitStage()
    const target = open ? close : gear
    target.focus({ preventScroll: true })
  }
  gear.onclick = () => showControls(true)
  close.onclick = () => showControls(false)
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      showControls(false)
    }
  })

  // ── A fader: label, value and a slider ──
  const fader = (box: Element, label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, change: (v: number) => void, reset?: number) => {
    const row = document.createElement('label')
    row.className = 'fader'
    row.innerHTML = `<span><span>${esc(label)}</span><output></output></span><span class="vx-slider"><input type="range"></span>`
    const input = row.querySelector('input')!, out = row.querySelector('output')!
    Object.assign(input, { min: String(min), max: String(max), step: String(step), value: String(value) })
    input.setAttribute('aria-label', label)
    out.textContent = fmt(value)
    input.oninput = () => { const v = Number(input.value); out.textContent = fmt(v); change(v) }
    if (reset !== undefined) input.ondblclick = () => { input.value = String(reset); input.oninput?.(new Event('input')) }
    box.append(row)
    return input
  }
  const deg = (v: number) => `${Math.round(v)}°`, pct = (v: number) => `${Math.round(v * 100)}%`

  const quality = $<HTMLSelectElement>('.quality'), upscale = $<HTMLSelectElement>('.upscale'), tier = $<HTMLSelectElement>('.scale-preset')
  const resolution = graphics.resolution, up = graphics.upscaler
  quality.value = graphics.get()
  upscale.value = up.get().mode
  upscale.disabled = !up.get().available
  quality.onchange = () => graphics.set(quality.value)
  upscale.onchange = () => up.setMode(upscale.value as UpscaleMode)
  const scale = fader($('.graphics'), 'Render resolution', 0.3, 1, 0.01, resolution.get().scale, pct,
    (v) => { resolution.set({ scale: v }); tier.value = up.get().preset })
  tier.value = up.get().preset
  scale.disabled = tier.disabled = resolution.get().fixed
  tier.onchange = () => {
    up.setPreset(tier.value as UpscalePreset)
    scale.value = String(resolution.get().scale)
    scale.closest('label')!.querySelector('output')!.value = pct(resolution.get().scale)
    kit?.refresh(scale.closest('.vx-slider')!)
  }

  // ── Scene ──
  const sceneNote = $<HTMLParagraphElement>('.scene-note')
  const renderScene = () => {
    const light = wb.getLighting()
    $<HTMLSelectElement>('.scenes').value = light.preset
    const meta = STUDIO_LIGHT_PRESETS.find((p) => p.id === light.preset)
    sceneNote.textContent = meta?.description ?? 'Your own lights.'
  }
  $('.scenes').addEventListener('change', (e) => {
    const id = (e.target as HTMLInputElement).value as StudioLightPresetId
    void wb.setLighting({ preset: id }).then(() => { renderScene(); renderLights(); renderSky() })
  })

  // ── Car: variants, paint, finish, lamps ──
  const model = root.querySelector<HTMLSelectElement>('.model')
  const finishes = new Map<string, { colour: string; finish: number | null; lamps: boolean }>()
  if (model) model.onchange = () => {
    const next = record.cars?.find(item => item.car === model.value)
    if (!next || next.unavailable) return
    const swap = () => {
      if (model.value !== next.car || record.car === next.car) return
      finishes.set(record.car, { colour: picked.colour, finish: picked.finish, lamps: lamps.checked })
      choose(next.car)
      Object.assign(record, next)
      caption.textContent = next.carName
      $('header h1').textContent = next.carName
      document.title = `Car Podium · ${next.carName}`
      const restored = finishes.get(next.car)
      picked.set(restored ?? null)
      lamps.checked = restored?.lamps ?? false
      renderVariants()
      renderCameras()
      const url = new URL(location.href)
      url.searchParams.set('model', model.value)
      url.searchParams.delete('asset')
      url.searchParams.delete('variant')
      history.replaceState(history.state, '', url)
    }
    if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(swap)
    } else swap()
  }
  const sendPaint = (patch: Record<string, unknown>) => { void wb.action('setPaint', patch).catch((err: unknown) => console.warn(`paint: ${String(err)}`)) }
  const factory = $<HTMLButtonElement>('.paint-reset')
  factory.textContent = 'Reset'
  factory.setAttribute('aria-label', 'Restore factory paint')
  const picked = paintPicker(root, 'podium', (c) => {
    if (c.reset) sendPaint({ reset: true })
    else if (c.colour) sendPaint({ colour: hexToPaint(c.colour) })
    else if (c.finish !== undefined) sendPaint({ material: c.finish })
  })
  const variants = $<HTMLDivElement>('.variants')
  const renderVariants = () => {
    const asset = wb.status().asset as { variant?: number; variants?: string[] } | null
    const names = asset?.variants ?? []
    // Keyed on the names: the kit's voxels add children of their own to the group.
    if (variants.dataset.names !== names.join('|')) {
      variants.dataset.names = names.join('|')
      kit?.release(variants)
      variants.innerHTML = names.map((n, i) => `<label><input type="radio" name="podium-variant" value="${i}">${esc(title(n))}</label>`).join('')
      adopt(variants)
    }
    for (const input of variants.querySelectorAll('input')) input.checked = Number(input.value) === asset?.variant
  }
  variants.addEventListener('change', (e) => {
    picked.set(null)
    void wb.setVariant(Number((e.target as HTMLInputElement).value))
  })
  const lamps = $<HTMLInputElement>('.lamps')
  lamps.onchange = () => { void wb.action('setLamps', lamps.checked ? { head: 1.4, brake: 1, reverse: 0 } : { head: 0, brake: 0, reverse: 0 }) }

  // ── Camera ──
  const free = $<HTMLInputElement>('.free-camera')
  const cameraNote = $<HTMLElement>('.camera-note'), orbitNote = cameraNote.textContent
  free.onchange = () => {
    camera.setFree(free.checked)
    cameraNote.textContent = free.checked ? 'Click the scene to look around. Use WASD to move. On touch, drag left to move and right to look.' : orbitNote
  }
  const cameras = $<HTMLDivElement>('.cameras')
  const renderCameras = () => {
    const have = new Set(wb.presets().map((p) => p.name))
    const offered = CAMERAS.filter(([id]) => have.has(id))
    if (cameras.dataset.names === offered.map(([id]) => id).join('|')) return
    cameras.dataset.names = offered.map(([id]) => id).join('|')
    cameras.innerHTML = offered.map(([id, name]) => `<button class="vx-button" type="button" data-camera="${id}">${esc(name)}</button>`).join('')
    adopt(cameras)
  }
  cameras.addEventListener('click', (e) => {
    const id = (e.target as Element).closest<HTMLElement>('[data-camera]')?.dataset.camera
    if (id) camera.go(id)
  })

  // ── Lights: the rig's turn and each light ──
  const rigBox = $<HTMLDivElement>('.rig'), lightsBox = $<HTMLDivElement>('.lights')
  const renderLights = () => {
    const light = wb.getLighting()
    rigBox.replaceChildren()
    fader(rigBox, 'Turn the rig', 0, 360, 1, Math.round(light.rigYawDeg), deg, (v) => { void wb.setLighting({ rigYawDeg: v }) })
    lightsBox.replaceChildren()
    const row = (id: string, label: string, enabled: boolean, color: readonly [number, number, number], intensity: number, max: number, tube: boolean) => {
      const el = document.createElement('div')
      el.className = 'light'
      el.innerHTML = `<label class="vx-toggle"><input type="checkbox" role="switch"><span class="vx-switch"></span></label><input type="color"><span class="name"></span><span class="vx-slider"><input type="range" min="0" max="${max}" step="0.1"></span>`
      const [on, colour, range] = el.querySelectorAll('input')
      on.checked = enabled
      on.setAttribute('aria-label', `${label} on`)
      colour.value = linearRgbToHex([...color] as [number, number, number])
      colour.setAttribute('aria-label', `${label} colour`)
      range.value = String(intensity)
      range.setAttribute('aria-label', `${label} brightness`)
      el.querySelector('.name')!.textContent = label
      on.onchange = () => { void wb.setLighting({ toggleLight: { id, enabled: on.checked } }) }
      colour.oninput = () => { const c = hexToLinearRgb(colour.value); void wb.setLighting(tube ? { updateTube: { id, color: c } } : { updatePoint: { id, color: c } }) }
      range.oninput = () => { const v = Number(range.value); void wb.setLighting(tube ? { updateTube: { id, intensity: v } } : { updatePoint: { id, intensity: v } }) }
      lightsBox.append(el)
    }
    for (const t of light.tubes) row(t.id, t.label, t.enabled, t.color, t.intensity, 10, true)
    for (const p of light.points) row(p.id, p.label, p.enabled, p.color, p.intensity, 4, false)
    adopt(rigBox); adopt(lightsBox)
  }

  // ── Sun and room ──
  const skyBox = $<HTMLDivElement>('.sky')
  const renderSky = () => {
    const light = wb.getLighting()
    skyBox.replaceChildren()
    fader(skyBox, 'Sun direction', 0, 360, 1, Math.round(light.sunAzimuthDeg), deg, (v) => { void wb.setLighting({ sunAzimuthDeg: v }) })
    fader(skyBox, 'Sun height', -25, 85, 1, Math.round(light.sunElevationDeg), deg, (v) => { void wb.setLighting({ sunElevationDeg: v }) })
    fader(skyBox, 'Dark room', 0, 1, 0.02, light.darkBackdrop, pct, (v) => { void wb.setLighting({ darkBackdrop: v, envDim: v }) })
    fader(skyBox, 'Floor gloss', 0, 1, 0.02, light.floorGloss, pct, (v) => { void wb.setLighting({ floorGloss: v }) })
    fader(skyBox, 'Soft light', 0, 1, 0.02, light.overcast, pct, (v) => { void wb.setLighting({ overcast: v }) })
    fader(skyBox, 'Wet', 0, 1, 0.05, light.rain, pct, (v) => { void wb.setLighting({ rain: v }) })
    adopt(skyBox)
  }

  // ── Paint and brightness knobs ──
  const knobsBox = $<HTMLDivElement>('.knobs')
  const renderKnobs = () => {
    const knobs = wb.getKnobs() as unknown as Record<string, number>
    knobsBox.replaceChildren()
    for (const spec of WORKBENCH_KNOB_SPECS) {
      if (!(spec.key in KNOBS)) continue
      fader(knobsBox, KNOBS[spec.key], spec.min, spec.max, 0.01, knobs[spec.key], (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ [spec.key]: v }) }, spec.defaultValue)
    }
    adopt(knobsBox)
  }
  $<HTMLButtonElement>('.knobs-reset').onclick = () => { void wb.resetKnobs().then(renderKnobs) }

  renderScene(); renderVariants(); renderCameras(); renderLights(); renderSky(); renderKnobs()
  if (!plainOnly) {
    const at = new URL('../kit/src/index.js', import.meta.url).href
    void import(at).then((k: Kit) => { kit = k; k.adopt(gear); k.adopt(root) }).catch(() => {})
  }
  ;(globalThis as unknown as { engine: { podium?: object } }).engine.podium = { root, record }
  return { root }
}
