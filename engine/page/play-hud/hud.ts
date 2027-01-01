// Wire the HUD controllers and run their frame updates in input, measurement and paint order.
import { actions } from "../actions.ts"
import { ensureStylesheet } from "../css-link.ts"
import { watchHudScale } from "../hud-shell.ts"
import { PAD } from "../input.ts"
import { toolCaption, toolIcon } from "../radial.ts"
import { placeEnterKey } from "../hud-enter.ts"
import { emoteWheel } from "./emote-wheel.ts"
import { getGlobalEngine, type HudOptions } from "./context.ts"
import { actionCues } from "./cues.ts"
import { hudKit } from "./kit.ts"
import { bodyProjection, hudPlacement, meets } from "./layout.ts"
import { quickMenu } from "./quick-menu.ts"
import { shooterHud } from "./shooter.ts"
import { toolWheel } from "./tool-wheel.ts"
import { wheelCue } from "./wheel-cue.ts"
import { thumbStick, touchKeys } from "./touch.ts"
import { HUDS, MOVES, toolSvg, type Box, type HudMode, type PlayHud } from "./weapons.ts"

export function playHud(o: HudOptions): PlayHud {
  const asked = new URLSearchParams(location.search).get('hud')
  const mode: HudMode = (HUDS as readonly string[]).includes(asked ?? '') ? (asked as HudMode) : 'wheel'
  const root = o.ui.root, html = document.documentElement
  const { body, parts } = bodyProjection(o)
  root.dataset.hud = mode
  html.dataset.hud = mode
  ensureStylesheet(new URL('./play-hud.css', import.meta.url).href, 'play-hud')
  watchHudScale()
  const coarse = matchMedia('(pointer: coarse)')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

  const place = hudPlacement()
  const kit = hudKit(o, coarse)
  const cues = actionCues(o, kit.kitDo, place, reducedMotion)
  const stick = thumbStick(o, kit.kitDo, place)

  // ── The tool's key: on a desk (wheel) the held tool and its key; by touch, among the thumb's keys ──
  const initialWheelKey = actions.glyph('toolWheel', 'keyboard')
  const initialRewindKey = actions.glyph('rewind', 'keyboard')
  // (On a desk, the weapon pod (#1329): a machined housing, not a voxel key, so the kit does not build it.)
  const held = Object.assign(document.createElement('button'), {
    className: 'vx-machined sm held',
    type: 'button',
    innerHTML: '<span class="wp-read"><span class="wp-ammo"><b class="wp-mag"></b><span class="wp-res"></span></span><span class="name"></span></span><span class="ic"></span>',
  })
  held.title = `${initialWheelKey} (hold) · Choose tool   ${initialWheelKey} (tap) · Swap back   ${initialRewindKey} · Rewind time`
  held.setAttribute('aria-haspopup', 'dialog')
  held.dataset.playKey = ''
  held.setAttribute('data-vx-surface', 'hardware')
  held.setAttribute('data-vx-gpu-ready', '')
  held.setAttribute('data-vx-depth', '3')
  held.setAttribute('data-vx-glass', '')
  // (No bolts, its own or a glass build's cast-in standoffs: they have no room in a strip this low and stood in the count.)
  held.setAttribute('data-vx-flush', '')
  const wpMag = held.querySelector<HTMLElement>('.wp-mag')!, wpRes = held.querySelector<HTMLElement>('.wp-res')!
  // (Kept text nodes: written every shot, a replaced node would restyle other panels, #974.)
  const wpMagText = wpMag.appendChild(document.createTextNode('')), wpResText = wpRes.appendChild(document.createTextNode(''))
  root.append(held)
  const toolkey = Object.assign(document.createElement('button'), { className: 'vx-button toolkey', type: 'button', innerHTML: '<span class="ic"></span><span class="name"></span>' })
  root.querySelector('.act')?.append(toolkey)
  const timeStopPill = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'time-stop-pill',
    hidden: true,
    textContent: coarse.matches ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${initialRewindKey} to resume`,
  })
  timeStopPill.setAttribute('role', 'status')
  timeStopPill.setAttribute('aria-label', 'Resume time')
  timeStopPill.setAttribute('data-hud-clear', '')
  timeStopPill.addEventListener('click', (e) => {
    e.stopPropagation()
    getGlobalEngine()?.rewind?.end?.()
  })
  root.append(timeStopPill)

  // These callbacks run after construction. Mount in DOM order and bind the tools before emotes.
  const shooter = shooterHud(o, reducedMotion, { held, wpMagText, wpResText }, (text) => wheel.wheelAmmo(text))
  kit.adoptOne(toolkey)
  const touchControls = touchKeys(root, coarse)
  const wheelKey = wheelCue(root, held)
  const wheel = toolWheel(o, mode, coarse, held, toolkey, () => {
    wheelKey.opened()
    if (quick.open) quick.set(false)
    emotes.choose(false)
  })
  const { current, name, take } = wheel
  const holster = () => { if (current() >= 0) take(-1) }
  const quick = quickMenu(o, coarse, () => wheel.open)

  let shownTool = -2, lastHeldKey = ''
  function syncToolKeys(t: number, touch: boolean) {
    if (t !== shownTool) {
      shownTool = t
      const label = t < 0 ? 'Holstered' : name(t), ic = toolSvg(label)
      // (The pod: the tool's crisp voxel silhouette and its whole name; nothing at all while holstered, #1329. A tool without
      // a picture has its name alone: a boxed first letter there reads as a key to press, #2969.)
      held.querySelector('.ic')!.innerHTML = toolIcon(label)
      held.querySelector('.name')!.textContent = label
      html.classList.toggle('holstered', t < 0)
      const wheelGlyph = o.input.device === 'pad' ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${wheelGlyph} to draw or hold ${wheelGlyph} to choose a tool` : `Tool: ${label}. Tap ${wheelGlyph} to holster or hold ${wheelGlyph} to choose another`)
      toolkey.querySelector('.ic')!.innerHTML = ic
      toolkey.querySelector('.name')!.textContent = toolCaption(label, 'key')
      toolkey.setAttribute('aria-label', mode === 'wheel' ? `Tool: ${label}. Hold and slide to choose another` : `Tool: ${label}. Tap for the next`)
      const useIc = root.querySelector<HTMLElement>('.act .use .ic')
      if (useIc) useIc.innerHTML = ic
      if (o.ui.kit && toolkey.offsetWidth) o.ui.kit.refresh?.(toolkey)
      cues.invalidate()
    }
    // Ensure Use icon is populated once decorated even if tool did not change this frame.
    if (touch) {
      const useIc = shooter.useKey()?.getElementsByClassName('ic')[0]
      if (useIc && !useIc.firstElementChild) useIc.innerHTML = toolSvg(t < 0 ? 'Holstered' : name(t))
    }
  }

  function syncBindings(t: number, pad: boolean) {
    const heldKey = pad ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
    const rewindKey = actions.glyph('rewind', pad ? 'pad' : 'keyboard')
    if (heldKey !== lastHeldKey) {
      lastHeldKey = heldKey
      held.title = pad ? `LB · Choose tool   ${rewindKey} · Stop or start time` : `${heldKey} (hold) · Choose tool   ${heldKey} (tap) · Swap back   ${rewindKey} · Rewind time`
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${heldKey} to draw or hold ${heldKey} to choose a tool` : `Tool: ${name(t)}. Tap ${heldKey} to holster or hold ${heldKey} to choose another`)
    }
  }

  actions.onChange(() => {
    kit.wandKeyed()
    lastHeldKey = ''
    quick.bindingsChanged()
  })

  wheel.bindInput()
  // The emotes are a wheel of their own (emote-wheel.ts). What is in hand is put away for one, and taking anything up ends it.
  const emotes = emoteWheel({
    root,
    input: o.input,
    emotes: () => o.emotes?.() ?? [],
    ready: () => o.engaged() && o.me.canEmote && !o.vehicle?.() && !(coarse.matches && root.classList.contains('open')),
    start(name) { if (o.me.emote(name)) holster() },
    opening() { if (wheel.open) wheel.close(); if (quick.open) quick.set(false) },
  })

  // ── The place's name: shown for a few seconds when it changes (bay.ts writes it) ──
  let arrived = 0
  let placeName = ''
  const named = () => { arrived = performance.now() }
  // (bay.ts writes `street · nearest address` every half second: only another street is an arrival, not the next house number.)
  const street = (el: Element) => (el.textContent ?? '').split('·')[0].trim()
  const watchName = () => {
    const where = document.getElementById('where')
    if (!where) return false
    new MutationObserver(() => {
      const now = street(where)
      if (now !== placeName) { placeName = now; named() }
    }).observe(where, { childList: true, characterData: true, subtree: true })
    placeName = street(where)
    return true
  }
  if (!watchName()) { const wait = setInterval(() => { if (watchName()) clearInterval(wait) }, 500) }

  // ── quiet: the controls are put away while the picture holds the pointer, and by touch a moment after the last touch ──
  // (Idle is no pointer down for five seconds: a thumb steering, or a finger on the hour's fader, is not idle however long it stays.)
  let touched = performance.now()
  const down = new Set<number>()
  addEventListener('pointerdown', (e) => { down.add(e.pointerId); touched = performance.now() }, true)
  for (const t of ['pointerup', 'pointercancel'] as const) addEventListener(t, (e) => { down.delete(e.pointerId); touched = performance.now() }, true)
  const idle = (now: number) => down.size === 0 && now - touched > 5000 && !root.classList.contains('open')

  // ── Every frame ──
  let inside = false, panelWas = false, lit = false
  let aimMetAt = -Infinity
  placeEnterKey()
  o.watch((gap) => {
    kit.flushKit()
    wheel.checkInput()
    const eng = o.engaged()
    emotes.frame(touchControls.isCoarse)
    if (o.me.emoting && current() >= 0) o.me.emote(null)
    // What is in hand is put away as the jetpack lights (#2451); it can be taken up again in the air.
    if (o.me.jet.on !== lit) { lit = o.me.jet.on; if (lit) holster() }
    kit.firstLook()
    if (!eng) return
    const now = performance.now(), touch = touchControls.isCoarse
    kit.frame(now, touch, touchControls.decorateAction)
    touchControls.frame(touch)

    // (Come in: where one is, said once on arrival.)
    if (!inside) { inside = true; named(); cues.enter() }
    wheel.orientBank()
    const safe = cues.safe(), vw = innerWidth, vh = innerHeight
    const bounds = body()
    const all = parts()
    // The aim's dot is not laid over the body: where the eye comes in close behind it (a thumb on the body walks it
    // back, on a phone on its side) the middle of the picture is the body, and the body is the mark then. (The dot as
    // drawn, index.html #aim: 5 px and its 1 px ring. Standing on a phone on its side the head is 4 px under it.)
    // It comes back only once clear for 300 ms: walking, the head bobs across it (10 times a second, measured).
    // Shoulder aim keeps the body on screen. A head inside the crosshair
    // must never hide it, even during the carry dot's 300 ms cooldown.
    const aimHalf = 3.5
    const dot: Box = { left: vw / 2 - aimHalf, top: vh / 2 - aimHalf, right: vw / 2 + aimHalf, bottom: vh / 2 + aimHalf }
    if (all.some((p) => meets(dot, p))) aimMetAt = now
    const wantAimBody = !shooter.telemetry?.raised && now - aimMetAt < 300
    // The tool's name and crisp icon on its keys (and on the mobile Use button).
    const t = current()
    wheel.remember(t)
    syncToolKeys(t, touch)

    const prompts = cues.prompts(now, gap, touch, shooter.telemetry)
    const { pad, falling } = prompts
    syncBindings(t, pad)
    wheelKey.frame(now, mode === 'wheel' && !touch && !o.vehicle?.() && !wheel.open && !quick.open && !emotes.open, t, pad)
    cues.layout(prompts,
      { now, gap, touch, blocked: wheel.open || quick.open, wantAimBody, tool: t },
      { safe, vw, vh, bounds, parts: all },
    )
    stick(all)

    // While the radial tool wheel is open, the body stands: what is held to move it is let go each frame, before
    // it is read (person.ts). (Keys only: by touch a thumb on the stick still steers, as one moves while changing a weapon
    // in a game on a phone.)
    if (wheel.open) {
      for (const code of MOVES) o.input.hold(code, false)
      for (const moveId of ['moveForward', 'moveBack', 'moveLeft', 'moveRight', 'sprint', 'jump', 'crouch'] as const) {
        o.input.hold(actions.codeOf(moveId), false)
      }
    }
    // The sky's panel opened over the tools: the choice is left as it was. (As it opens: on a desk that came in by no
    // roof, the panel is open from the start, and was found to close the wheel the frame after E opened it.)
    const panelOpen = root.classList.contains('open')
    if (wheel.open && panelOpen && !panelWas) wheel.close()
    quick.frame(panelOpen || wheel.open)
    panelWas = panelOpen
    // The head is not turned while a tool is chosen. With the picture holding the pointer, what the mouse moved is the
    // wheel's: a direction from the middle, kept within reach, shown by a dot (inside the ring nothing is marked).
    if (wheel.open) { const [r, u] = o.input.turn(); wheel.aimBy(r, u) }
    // quiet: away while the picture holds the pointer (a desk) or a while after the last touch; a tool chosen shows its bank.
    if (mode !== 'context') {
      html.classList.toggle('away', touch ? idle(now) : o.input.locked)
      root.classList.toggle('rest', touch && idle(now))
    }
    wheel.showFlash(now)
    html.classList.toggle('arrived', now - arrived < 4500)
    // Keep reticle visibility synchronized on non-shooter swaps (holster / Charge / aimed spells / melee / build wand).
    html.classList.toggle('unarmed', !shooter.isReticleArmed())
    // Under the canopy the middle of the picture is the cloth: the aim's dot is put away until the feet are down.
    html.classList.toggle('hung', o.me.canopy)
    html.classList.toggle('freefall', falling)
    const frozen = getGlobalEngine()?.rewind?.state === 'frozen'
    if (timeStopPill.hidden === frozen) timeStopPill.hidden = !frozen
    const stopText = pad ? `TIME STOPPED · ${actions.glyph('rewind', 'pad')} to resume` : touch ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${actions.glyph('rewind', 'keyboard')} to resume`
    if (frozen && timeStopPill.textContent !== stopText) timeStopPill.textContent = stopText
  })
  return {
    mode,
    get hudMode() { return shooter.hudMode },
    body,
    parts,
    get choosing() { return wheel.open || emotes.open },
    get emotesOpen() { return emotes.open },
    emotes: (on) => emotes.choose(on),
    choose: wheel.choose,
    holster,
    get quickMenuOpen() { return quick.open },
    quickMenu: (nextOpen) => quick.set(nextOpen === undefined ? !quick.open : nextOpen),
    setQuickMenuActions: quick.setActions,
    setExperimental: wheel.setExperimental,
    get experimentalEnabled() { return wheel.experimentalEnabled },
    setShooter: shooter.setShooter,
    setHitmarkers: shooter.setHitmarkers,
    flashHitmarker: shooter.flashHitmarker,
    get shooterState() { return shooter.shooterState },
  }
}
