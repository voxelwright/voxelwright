import { applyHardwareBuild, HARDWARE_BUILD_KEY, HARDWARE_PRESETS, loadHardwareBuild, resolveHardwareBuild, saveHardwareBuild } from '../../engine/kit/src/core/hardware-theme.js'
import { bindHardwareRange, mountStereoVu } from '../../engine/kit/src/core/hardware-controls.js'
import { auditionSwitchSound } from '../../engine/kit/src/core/sound.js'

// Seven offset traces through the same sampled signal. Contour changes its envelope;
// a scan advances the sampling phase without requiring motion or an animation loop.
export function scopePaths(lamp, contour, scan) {
  const spread = contour / 100
  return Array.from({ length: 7 }, (_, row) => {
    const points = []
    for (let x = 0; x <= 300; x += 3) {
      const t = x / 300
      const envelope = Math.sin(Math.PI * t) ** 2
      const phase = t * Math.PI * (4 + lamp) + scan * .8 + row * .18
      const y = 12 + row * 7 - envelope * (5 + 9 * spread) * Math.sin(phase)
      points.push(`${x === 0 ? 'M' : 'L'}${x},${y.toFixed(1)}`)
    }
    return points.join('')
  })
}

// Presets include additional variants of the four cap families shown in the inspector.
export function capFamily(material) {
  if (material.startsWith('frosted-')) return 'frosted-purple'
  if (['low-profile-pbt', 'glazed-ceramic'].includes(material)) return 'sculpted-pbt'
  return material
}

export function renderSwatches(fields, build, mat) {
  const values = { ...build, deskMat: mat, keycapMaterial: capFamily(build.keycapMaterial) }
  const selected = new Map()
  for (const button of fields) {
    const field = button.dataset.field
    const active = values[field] === button.value
    button.setAttribute('aria-pressed', String(active))
    if (active) selected.set(field, button)
    if (field === 'deskMat') button.disabled = build.syncMatToEnclosure
  }
  return selected
}

// Keep preview edits across unrelated writes from another tab. Applying a single fitting
// must also preserve choices made by the other same-origin tools since this page opened.
export function hardwareWorkspace(storage) {
  let pending = {}
  let build = loadHardwareBuild(storage)
  function refresh() {
    build = resolveHardwareBuild({ ...loadHardwareBuild(storage), ...pending })
    return build
  }
  function edit(patch) {
    Object.assign(pending, patch)
    build = resolveHardwareBuild({ ...build, ...patch })
    return build
  }
  function apply() {
    refresh()
    let saved = false
    saveHardwareBuild(build, { setItem(key, value) {
      const destination = storage === undefined ? globalThis.localStorage : storage
      destination.setItem(key, value)
      saved = true
    } })
    if (saved) pending = {}
    return saved
  }
  return { refresh, edit, apply, get build() { return build } }
}

export function mountStudio(doc, win, { signal, navigate = href => win.location.assign(href) } = {}) {
  const root = doc.body
  const instrument = root.querySelector('.signal-face')
  if (instrument && win.navigator.gpu && signal) {
    let lite = false
    try { lite = win.localStorage.getItem('vw.studioLite') === '1' } catch { /* no storage */ }
    if (!lite) void import('./ui-kit-gpu.ts').then(({ lightInstrument }) => {
      if (!signal.aborted) return lightInstrument(instrument, root, signal)
    })
  }
  const find = selector => root.querySelector(selector)
  const all = selector => [...root.querySelectorAll(selector)]
  const hub = root.classList.contains('hub')
  const workspace = hardwareWorkspace()
  const lights = all('[data-light]')
  const fields = all('[data-field]')
  const buttons = all('[data-preset]')
  const ranges = all('.vx-craft-range > input').map(bindHardwareRange)
  signal?.addEventListener('abort', () => ranges.forEach(range => range.dispose()), { once: true })
  const match = find('#match'), metal = find('#hardware-finish'), sound = find('#switch-sound'), result = find('#result')

  function render() {
    const { build } = workspace
    applyHardwareBuild(root, build)
    const percent = Math.round(build.lightingBrightness * 100)
    for (const light of lights) {
      light.value = String(percent)
      light.setAttribute('aria-valuetext', percent + '%')
    }
    for (const output of all('[data-percent]')) output.textContent = percent + '%'
    for (const range of ranges) range.sync()
    if (hub) return
    match.checked = build.syncMatToEnclosure
    const mat = root.getAttribute('data-vx-mat')
    find('[data-read-mat]').textContent = mat.replaceAll('-', ' ')
    metal.value = build.hardwareFinish
    sound.value = build.switchSound
    const selected = renderSwatches(fields, build, mat)
    for (const readout of all('[data-read]')) {
      const field = readout.dataset.read
      readout.textContent = selected.get(field).textContent.trim() + (field === 'lightingMode' ? ' · ' + percent + '%' : '')
    }
    for (const button of buttons) {
      const preset = HARDWARE_PRESETS[button.dataset.preset].build
      button.setAttribute('aria-pressed', String(Object.keys(preset).every(key => build[key] === preset[key])))
    }
  }
  function change(patch) {
    workspace.edit(patch)
    if (hub) workspace.apply()
    if (result) result.textContent = ''
    render()
  }
  for (const light of lights) light.addEventListener('input', () => change({ lightingBrightness: light.valueAsNumber / 100 }))
  function restore() {
    workspace.refresh()
    if (result) result.textContent = ''
    render()
  }
  win.addEventListener('pageshow', event => { if (event.persisted) restore() }, { signal })
  win.addEventListener('storage', event => { if (event.key === HARDWARE_BUILD_KEY || event.key === null) restore() }, { signal })

  const traces = find('[data-traces]')
  const paths = Array.from({ length: 7 }, () => {
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
    traces.append(path)
    return path
  })
  let lamp = 0, scan = 0
  const contour = find('#contour')
  function draw() {
    scopePaths(lamp, contour?.valueAsNumber ?? 46, scan).forEach((d, i) => paths[i].setAttribute('d', d))
  }
  render()
  draw()
  if (hub) {
    find('[data-capability="gpu"]').toggleAttribute('data-on', Boolean(win.navigator.gpu))
    find('[data-capability="audio"]').toggleAttribute('data-on', Boolean(win.AudioContext || win.webkitAudioContext))
    mountStereoVu(find('.vx-craft-vu'))(-6, -10)
  } else {
    for (const button of buttons) button.addEventListener('click', () => change(HARDWARE_PRESETS[button.dataset.preset].build))
    for (const button of fields) button.addEventListener('click', () => {
      if (button.disabled) return
      const value = button.value === 'frosted-purple' && workspace.build.enclosure === 'jade-poly' ? 'frosted-jade' : button.value
      change({ [button.dataset.field]: value })
    })
    match.addEventListener('change', () => change({ syncMatToEnclosure: match.checked }))
    metal.addEventListener('change', () => change({ hardwareFinish: metal.value }))
    const auditionFailed = () => { if (result) result.textContent = 'This browser could not play the switch sound.' }
    const audition = () => { auditionSwitchSound(workspace.build.switchSound).catch(auditionFailed) }
    sound.addEventListener('change', () => { change({ switchSound: sound.value }); audition() })
    find('.audition').addEventListener('click', audition)
    const lamps = all('[data-lamp]')
    for (const button of lamps) button.addEventListener('click', () => {
      lamp = Number(button.dataset.lamp)
      for (const key of lamps) key.setAttribute('aria-pressed', String(key === button))
      find('[data-lamp-name]').textContent = button.textContent.trim()
      traces.style.setProperty('--trace', ['#f5bd79', '#8adbe0', '#d5b0f2', '#fa9c7f'][lamp])
      draw()
      audition()
    })
    find('#scan').addEventListener('click', () => { scan++; draw(); audition() })
    contour.addEventListener('input', draw)
    find('#apply').addEventListener('click', () => {
      // The shared kit deliberately tolerates blocked/full storage. Report a session-only
      // preview when the browser could not actually write the build.
      result.textContent = workspace.apply() ? 'Applied to workspace.' : 'Preview active. This browser could not save your build.'
      render()
    })
  }
  const bays = new Map(all('[data-shortcut]').map(link => [link.dataset.shortcut, link.href]))
  win.addEventListener('keydown', event => studioShortcut(event, {
    bays, navigate,
    turn: steps => change({ lightingBrightness: (Math.round(workspace.build.lightingBrightness * 100) + steps) / 100 }),
    scan: () => find('#scan').click(),
  }), { signal })
}

// Leave native editing, activation and modified browser shortcuts to the focused control.
export function studioShortcut(event, { bays, navigate, turn, scan }) {
  if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing ||
      event.target.isContentEditable || event.target.closest?.('input, select, textarea, [role="textbox"]')) return
  if (bays.size) {
    if (!bays.has(event.key)) return
    event.preventDefault()
    navigate(bays.get(event.key))
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    turn(event.key === 'ArrowRight' ? 1 : -1)
  } else if (event.key === ' ' && !event.target.closest?.('button, a')) {
    event.preventDefault()
    scan()
  }
}

export { mountStudio as mount }
