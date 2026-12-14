// The live photograph and showcase are views of the scene through the clear area of this deck.
import { applyHardwareBuild, loadHardwareBuild } from '../../../../../engine/kit/src/core/hardware-theme.js'
import { portraitOf } from '../garage.ts'
import { alias, FACES, NAME_LENGTH, STARTERS, starterIds, type Starter } from '../../../../../engine/page/driver.ts'

const style = /* css */ `
html.mack-scene :is(#where,#realm,#aim,#hud,#tools,#minimap,#card,#notices,#hood-toast,#ask,#said,#cues,[data-panel]:not([data-panel="mack"])) { visibility:hidden !important }
html.mack-scene :is(.vw-enter-hint,.vw-enter-key,#realm .cues,#cues,#card) { display:none !important }
#mack { position:fixed; inset:0; box-sizing:border-box; display:flex; flex-direction:column; pointer-events:none; z-index:19;
  --pad:clamp(12px,3vmin,32px); --blue:#9ef5f1; --gold:#ffd481;
  padding:max(var(--pad),env(safe-area-inset-top)) max(var(--pad),env(safe-area-inset-right)) max(var(--pad),env(safe-area-inset-bottom)) max(var(--pad),env(safe-area-inset-left));
  font:500 16px/1.38 var(--vx-font,system-ui); color:#f7f6f0 }
#mack *,#mack *:before,#mack *:after { box-sizing:border-box }
#mack [hidden],#mack[hidden],html:is(.drawer,.map-open,.phone-open,.choosing) #mack:not([data-view=travel]) { display:none !important }
#mack button,#mack input { pointer-events:auto; min-height:44px; font:inherit; border:0; color:inherit; touch-action:manipulation }
#mack button { padding:9px 16px; border-radius:9px; cursor:pointer; font-weight:700; background:#16191df2; box-shadow:inset 0 0 0 1px #ffffff26,0 3px 10px #0005 }
#mack button:active:enabled { transform:translateY(2px) }
#mack button:disabled { opacity:.66; cursor:default }
#mack :focus-visible { outline:3px solid var(--blue); outline-offset:3px }
#mack .mk-skip { align-self:flex-end; font-size:14px; position:relative; z-index:2 }
#mack .mk-quote { width:min(800px,100%); margin:auto auto 0; border-radius:12px; background:#111317ef; box-shadow:inset 0 0 0 1px #ffffff29,0 4px 20px #0005;
  padding:16px 18px; display:flex; flex-wrap:wrap; align-items:center; gap:12px; text-wrap:pretty; font-size:clamp(15px,2.2vh,21px) }
#mack .mk-quote p { margin:0; flex:1 1 230px; overflow-wrap:anywhere }
#mack b,#mack label,#mack output,#mack .mk-window span { font:700 12px/1.3 var(--vx-mono,ui-monospace,monospace); text-transform:uppercase; letter-spacing:.085em }
#mack .mk-quote b { display:block; color:var(--gold); margin-bottom:3px }
#mack .mk-quote button { margin-left:auto; background:#32343b; font-size:14px }
#mack .mk-deck { flex:1; min-height:0; display:flex; align-items:center; justify-content:space-around; gap:14px; padding-top:8px }
#mack .mk-window { position:relative; width:min(32vw,42vh); height:min(49vh,40vw); border:1px solid #aefdfb7a; border-radius:6px;
  box-shadow:0 0 0 4px #11292f7a,inset 0 0 22px #08262f59; background-image:repeating-linear-gradient(#99ffff0d 0 1px,transparent 1px 4px) }
#mack .mk-window::before,#mack .mk-window::after { position:absolute; inset:-2px; content:""; border:3px solid var(--gold); border-radius:6px;
  clip-path:polygon(0 0,22px 0,22px 100%,0 100%,0 calc(100% - 22px),100% calc(100% - 22px),100% 100%,calc(100% - 22px) 100%,calc(100% - 22px) 0,100% 0,100% 22px,0 22px) }
#mack .mk-window span { position:absolute; bottom:9px; left:10px; background:#0b1a1ce0; color:var(--blue); padding:4px 8px; border-radius:4px }
#mack[data-view=starter] .mk-window { flex:1; width:auto; height:100%; visibility:hidden }
#mack form { pointer-events:auto; width:min(400px,46vw); flex:none; display:grid; gap:14px; max-height:100%; overflow:auto; overscroll-behavior:contain;
  background:var(--vx-craft-plate,linear-gradient(145deg,#34373b,#191b20)); box-shadow:inset 0 1px #ffffff50,inset 0 -3px #08090b,0 14px 44px #0008;
  border:1px solid #111316; color:var(--vx-craft-ink,#f5f3ec); border-radius:17px; padding:22px }
#mack h2 { font:800 clamp(17px,2.6vh,23px)/1.12 var(--vx-font,system-ui); margin:0; letter-spacing:.005em; text-transform:uppercase; text-wrap:balance }
#mack .mk-screen { color:var(--blue); background:linear-gradient(135deg,#102c33,#091a1e); border-radius:9px; padding:16px; box-shadow:inset 0 3px 8px #000b,0 1px #ffffff38; display:grid; gap:14px }
#mack input { font:600 19px var(--vx-mono,monospace); letter-spacing:.015em; width:100%; min-width:0; display:block; background:#061214; border:1px solid #87efe991; border-radius:4px; padding:7px 9px; color:#fff; margin-top:6px }
#mack input::placeholder { color:#b7cdc9; font-size:16px }
#mack .mk-step { display:grid; grid-template-columns:52px 1fr 52px; gap:10px; align-items:center; text-align:center }
#mack .mk-step button { font-size:22px; padding:0 }
#mack .mk-cars { display:grid; gap:7px }
#mack .mk-cars button { display:grid; grid-template-columns:34% 1fr; position:relative; padding:4px 8px 4px 4px; align-items:center; gap:12px; text-align:left; background:#101115; color:#f4f2ea }
#mack .mk-cars img { width:100%; border-radius:5px }
#mack .mk-cars small { display:block; color:#d1d1ce; font-size:13px; font-weight:550 }
#mack .mk-cars [aria-pressed=true] { box-shadow:inset 0 0 0 2px var(--gold); background:#302922 }
#mack .mk-cars [aria-pressed=true] small { color:var(--gold) }
#mack form p { margin:0; line-height:1.35; font-size:15px; text-wrap:pretty }
#mack form p b { color:var(--gold); margin-right:7px }
#mack form button.vx-hw-key { background:var(--vx-craft-cap,linear-gradient(#3e424a,#262930)); color:var(--vx-craft-cap-ink,#f9f8f4); box-shadow:inset 0 1px #ffffff40,inset 0 -4px #0004,0 2px 3px #0007 }
#mack form button[data-vx-kind=main] { background:var(--vx-craft-primary,linear-gradient(#ff7856,#ed3e1f)); color:var(--vx-craft-primary-ink,#fffaf4); text-shadow:0 1px 2px #79250088; min-height:50px }
#mack output { display:block; color:var(--blue); text-wrap:balance }
#mack .mk-banner { align-self:center; margin-top:3px; padding:10px 18px; text-align:center; pointer-events:auto; background:#13171cef; box-shadow:inset 0 0 0 1px #ffffff29; border-radius:10px; font-weight:650; max-width:min(430px,100%) }
#mack .mk-banner b { color:var(--gold); display:block; margin-bottom:3px }
#mack .mk-pending { display:flex; gap:6px; padding:0; background:none; box-shadow:none; pointer-events:none }
#mack .mk-pending button { font-size:14px }
#mack[data-view=travel] { justify-content:center; background:#0e151a; transition:background .35s; pointer-events:auto }
#mack[data-view=travel] .mk-banner { background:transparent; box-shadow:none; font-size:24px }
#mack[data-view=travel] .mk-banner b { color:var(--blue) }
#mack .mk-error { flex:none; margin:auto; background:#1c1c20; padding:20px; border:1px solid #ffffff35; border-radius:12px; text-align:center }
#mack .mk-error button { margin-top:12px }
@media (orientation:portrait) {
  #mack { --pad:14px }
  #mack .mk-deck { flex-direction:column; justify-content:flex-end }
  #mack .mk-window { width:min(60vw,244px); height:auto; flex:1; max-height:310px; min-height:80px }
  #mack form { width:100%; padding:16px; gap:10px; max-height:calc(100% - 96px) }
  #mack .mk-screen { padding:12px; gap:8px }
  #mack h2 { font-size:18px }
  #mack .mk-quote { padding:14px }
  #mack .mk-cars { grid-template-columns:repeat(3,minmax(0,1fr)); gap:4px }
  #mack .mk-cars button { display:block; text-align:center; padding:6px 4px; font-size:13px; line-height:1.15 }
  #mack .mk-cars small { font-size:11px; margin:4px 0 }
  #mack .mk-cars img { display:block; margin-bottom:4px }
  #mack[data-view=road] .mk-banner { margin-top:114px; max-width:70vw }
}
@media (orientation:landscape) and (max-height:540px) {
  #mack { --pad:8px }
  #mack .mk-skip { position:absolute; top:max(8px,env(safe-area-inset-top)); left:max(8px,env(safe-area-inset-left)) }
  #mack .mk-deck { justify-content:space-between; padding:0 0 0 6vw }
  #mack form { padding:12px; gap:8px; width:min(380px,49vw) }
  #mack .mk-screen { padding:10px; gap:8px }
  #mack .mk-cars { grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px }
  #mack .mk-cars button { display:block; font-size:12px; line-height:1.15; text-align:center; padding:5px 3px }
  #mack .mk-cars small { display:none }
  #mack .mk-cars img { display:block; margin-bottom:3px }
  #mack form p { font-size:13px }
  #mack form button[data-vx-kind=main] { min-height:44px }
  #mack h2 { font-size:17px }
  #mack .mk-quote { padding:10px 12px; max-width:640px; font-size:14px }
  #mack[data-view=road] .mk-banner { max-width:40vw; font-size:13px }
}
@media (prefers-reduced-motion:reduce) { #mack * { transition:none !important } }
`

export interface MackKeys {
  next(): void
  skip(): void
  face(index: number): void
  print(name: string): void
  preview(model: Starter): void
  take(): void
  openPhone(): void
}

export function mackUi(keys: MackKeys) {
  const root = document.createElement('section')
  root.id = 'mack'
  root.setAttribute('aria-label', 'Mack’s Bay 2')
  root.innerHTML = `<style>${style}</style>
    <button type="button" class="mk-skip" aria-label="Skip intro and enter free roam">Skip</button>
    <div class="mk-deck" hidden>
      <div class="mk-window" aria-label="Live ID photo"><span>● Live</span></div>
      <form class="vx-machined" data-vx-surface="hardware" autocomplete="off">
        <h2></h2>
        <div class="mk-screen">
          <b>// Registry override</b>
          <label>Driver name<input type="text" aria-label="Driver name" placeholder="Pick an alias" maxlength="${NAME_LENGTH}" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="done"></label>
          <div class="mk-step">
            <button type="button" class="vx-hw-key" aria-label="Previous face">‹</button>
            <b aria-live="polite"></b>
            <button type="button" class="vx-hw-key" aria-label="Next face">›</button>
          </div>
        </div>
        <div class="mk-cars"></div>
        <p><b>Mack</b><span></span></p>
        <output role="status" hidden></output>
        <button type="submit" class="vx-hw-key" data-vx-kind="main"></button>
      </form>
    </div>
    <div class="mk-quote" hidden><p aria-live="polite"><b>Mack</b><span></span></p><button type="button">Continue</button></div>
    <div class="mk-banner" role="status" hidden><b></b><span></span></div>
    <div class="mk-pending mk-banner" hidden>
      <button class="mk-inbox" type="button">Open Mack’s message</button>
      <button class="mk-pass" type="button" aria-label="Skip intro and enter free roam">Skip</button>
    </div>
    <div class="mk-error" role="alert" hidden><div></div><button type="button">Try again</button></div>`
  document.body.append(root)
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const form = get<HTMLFormElement>('form'), input = get<HTMLInputElement>('input')
  const skip = get<HTMLButtonElement>('.mk-skip'), deck = get('.mk-deck'), view = get('.mk-window')
  const quote = get('.mk-quote'), banner = get('.mk-banner'), error = get('.mk-error'), status = get('output')
  const submit = get<HTMLButtonElement>('button[type=submit]'), next = get<HTMLButtonElement>('.mk-quote button')
  const retry = get<HTMLButtonElement>('.mk-error button')
  const inbox = get('.mk-pending')
  get('.mk-inbox').onclick = keys.openPhone
  get('.mk-pass').onclick = keys.skip
  const cars = get('.mk-cars'), screen = get('.mk-screen')
  const step = [...root.querySelectorAll<HTMLButtonElement>('.mk-step button')]
  let face = 0, starter: Starter = 'hoshi_wrt', ready = false
  applyHardwareBuild(form, loadHardwareBuild())
  const fit = () => {
    const viewport = window.visualViewport
    if (!viewport) return
    root.style.top = viewport.offsetTop + 'px'
    root.style.height = viewport.height + 'px'
    if (document.activeElement === input) input.scrollIntoView({ block: 'nearest' })
  }
  window.visualViewport?.addEventListener('resize', fit)
  window.visualViewport?.addEventListener('scroll', fit)
  fit()
  function show(mode: 'quote' | 'id' | 'starter' | 'road' | 'travel' | 'error' | 'wait') {
    inbox.hidden = true
    root.dataset.view = mode
    deck.hidden = mode !== 'id' && mode !== 'starter'
    quote.hidden = mode !== 'quote'
    banner.hidden = mode !== 'road' && mode !== 'travel'
    skip.hidden = mode === 'road' || mode === 'travel'
    error.hidden = mode !== 'error'
    if (!deck.hidden) {
      screen.hidden = mode !== 'id'
      cars.hidden = mode !== 'starter'
      form.scrollTop = 0
    }
    if (mode !== 'id') input.blur()
  }
  function hint(message = '') {
    status.hidden = !message
    status.textContent = message
    submit.disabled = !ready || (root.dataset.view === 'id' && !alias(input.value))
  }
  function cycle(i: number) {
    if (step[0].disabled) return
    ready = false
    face = (i + FACES.length) % FACES.length
    get('.mk-step b').textContent = 'Face ' + (face + 1) + ' / ' + FACES.length
    hint('Loading portrait…')
    keys.face(face)
  }
  function choose(id: Starter) {
    starter = id
    for (const el of cars.querySelectorAll('button')) el.setAttribute('aria-pressed', String(el.dataset.model === id))
    ready = false
    get('form p span').textContent = STARTERS[id].bark
    submit.textContent = 'Take the ' + STARTERS[id].name
    hint('Bringing it out…')
    keys.preview(id)
  }
  for (const model of starterIds) {
    const spec = STARTERS[model], picture = portraitOf(model, spec.color, spec.colour)
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.model = model
    button.innerHTML = `<img alt=""><span>${spec.name}<small>${spec.spec}</small></span>`
    const img = button.querySelector('img')!
    img.src = picture.url
    img.style.filter = picture.filter
    button.onclick = () => { if (starter !== model || !ready) choose(model) }
    cars.append(button)
  }
  input.oninput = () => {
    if (ready) hint(input.value && !alias(input.value) ? 'Use a name with letters or numbers' : '')
  }
  step[0].onclick = () => cycle(face - 1)
  step[1].onclick = () => cycle(face + 1)
  next.onclick = keys.next
  skip.onclick = keys.skip
  form.onsubmit = e => {
    e.preventDefault()
    if (!ready || submit.disabled) return
    ready = false
    submit.disabled = true
    if (root.dataset.view === 'id') {
      for (const button of step) button.disabled = true
      input.readOnly = true
      keys.print(alias(input.value))
    }
    else keys.take()
  }
  const key = (e: KeyboardEvent) => {
    if (e.isComposing || e.altKey || e.metaKey || e.ctrlKey || document.hidden || !root.offsetWidth) return
    const mode = root.dataset.view
    if (mode === 'road' || mode === 'travel') return
    if (e.key === 'Tab') {
      const controls = [...root.querySelectorAll<HTMLElement>('input,button:enabled')].filter(el => el.offsetWidth)
      const index = controls.indexOf(document.activeElement as HTMLElement)
      const i = e.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length
      controls[i]?.focus()
    } else if (e.target === input) return
    else if ((mode === 'id' || mode === 'starter') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const d = e.key === 'ArrowLeft' ? -1 : 1
      if (mode === 'id') cycle(face + d)
      else choose(starterIds[(starterIds.indexOf(starter) + d + starterIds.length) % starterIds.length])
    } else if ((e.key === 'Enter' || e.key === ' ') && !(e.target instanceof HTMLButtonElement)) {
      if (!e.repeat) (mode === 'quote' ? next : mode === 'error' ? retry : submit).click()
    } else return
    e.stopPropagation()
    e.preventDefault()
  }
  window.addEventListener('keydown', key, true)
  show('wait')
  return {
    get view() { return deck.hidden ? null : view.getBoundingClientRect() },
    get mode() { return root.dataset.view },
    wait() { show('wait') },
    line(text: string, label = 'Mack', action = 'Continue') {
      show('quote')
      get('.mk-quote b').textContent = label
      get('.mk-quote span').textContent = text
      next.textContent = action
    },
    id(line: string) {
      show('id')
      get('h2').textContent = 'San Francisco Citizen ID'
      get('form p span').textContent = line
      submit.textContent = 'Print ID'
      cycle(face)
    },
    cars() {
      show('starter')
      get('h2').textContent = 'Choose your starter car'
      choose(starter)
    },
    ready(message = '') {
      for (const button of step) button.disabled = false
      input.readOnly = false
      ready = !message
      hint(message)
    },
    banner(title: string, detail: string, travel = false) {
      show(travel ? 'travel' : 'road')
      get('.mk-banner b').textContent = title
      get('.mk-banner span').textContent = detail
    },
    message() {
      show('road')
      banner.hidden = true
      inbox.hidden = false
    },
    dismissMessage() { inbox.hidden = true },
    error(message: string, again: () => void) {
      show('error')
      get('.mk-error div').textContent = message
      retry.onclick = () => { show('wait'); again() }
    },
    destroy() {
      window.removeEventListener('keydown', key, true)
      window.visualViewport?.removeEventListener('resize', fit)
      window.visualViewport?.removeEventListener('scroll', fit)
      root.remove()
    },
  }
}
export type MackUi = ReturnType<typeof mackUi>
