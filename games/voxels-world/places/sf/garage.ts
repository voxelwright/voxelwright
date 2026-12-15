import { valetAsset } from '../../../../engine/page/valet-assets.ts'
// Vehicle portraits load when the phone app opens. The same choice powers the on-foot quick summon.
// A car bought at an Auto Store (#1088, save.ts `owned`) is marked as the player's and offers the paint it was bought in.
import { brandForCar, setBrandMark } from '../../../../engine/page/brands.ts'
import { paintName } from '../../../../engine/page/paint.ts'
import type { PhoneApp } from '../../../../engine/page/phone.ts'
import { save, type OwnedCarRecord } from '../../../../engine/page/save.ts'
import { carColors, carModels, type CarChoice } from '../../../../engine/page/summon.ts'
import { isStarter, STARTERS, starterIds, starterPaint } from '../../../../engine/page/driver.ts'
import { freeValetModels } from '../../../../engine/page/valet-models.ts'

/** Reuse the fleet portraits, including the civilian coupe's red paint as a mask for yellow. */
export function portraitOf(model: string, color: string, paint?: string) {
  const spec = isStarter(model) ? STARTERS[model] : null
  const own = spec && spec.colour === paint
  return {
    url: valetAsset((spec?.body ?? model) + '-' + (own ? spec.color : color) + '.webp').href,
    filter: own && model === 'valor_duelist' ? 'hue-rotate(59deg) saturate(1.7) brightness(1.55)' : '',
  }
}

export const SEA_GLASS = { colour: '#29c6af', finish: 1 } as const
// Special starters stay earned even when they have their own street mesh.
// The Marconi is also available as a regular test drive.
const earnedStarters = starterIds.filter(id => id !== 'saloon')

const finishes = {
  Red: { name: 'Garnet', chip: '#922d37' },
  Blue: { name: 'Midnight blue', chip: '#345991' },
  Green: { name: 'Racing green', chip: '#32634e' },
  White: { name: 'Porcelain', chip: '#f5f1e7' },
  Silver: { name: 'Sterling', chip: '#a6a9ac' },
} satisfies Record<CarChoice['color'], { name: string; chip: string }>

export function createGarageApp(choice: CarChoice, summon: () => Promise<unknown>, unavailable: () => string | null, owned: () => readonly OwnedCarRecord[] = () => save.collection(),
  prizes?: Pick<import('./north-beach.ts').LocalHistory, 'clean' | 'bronze' | 'rep'>): PhoneApp {
  return {
    id: 'garage', name: 'Valet', accent: 'linear-gradient(140deg,#384239,#121713)', order: 20,
    iconSvg: '<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><path d="m4 7 8 1 6 13-2 5z" fill="#e1c599"/><path d="m22 8 6-1-10 17z" fill="#b99b69"/></svg>',
    mount(container, ctx) {
      const models: Record<string, string> = { ...carModels }
      for (const id of earnedStarters) delete models[id]
      container.innerHTML = `
        <div class="garage">
          <header><i aria-hidden="true">V</i><h2>Valet</h2></header>
          <div class="garage-hero">
            <svg width="0" height="0" aria-hidden="true" style="position:absolute">
              <filter id="valet-sea-glass" color-interpolation-filters="sRGB">
                <feColorMatrix type="matrix" values="0.07 0.93 0 0 0  1.12 -0.12 0 0 0  0.93 -0.93 1 0 0  0 0 0 1 0"/>
              </filter>
            </svg>
            <img class="garage-portrait" alt="">
            <img class="car-brand-mark garage-badge" alt="" width="56" height="56" hidden>
          </div>
          <main>
            <label class="garage-model">
              <span>Your vehicle · <span class="garage-count"></span> models <em class="garage-free" hidden>Free</em></span>
              <span class="garage-model-row">
                <img class="car-brand-mark garage-icon" alt="" width="20" height="20" hidden>
                <select aria-label="Model"></select>
              </span>
            </label>
            <fieldset><legend>Finish <strong></strong></legend><div class="garage-colors"></div></fieldset>
            <label class="garage-rims" hidden><input type="checkbox"> Bronze twin spokes</label>
            <button type="button" class="garage-call"><span>Request vehicle</span><b aria-hidden="true">→</b></button>
            <output aria-live="polite"></output>
            <details class="garage-shelf" hidden><summary></summary><div></div></details>
          </main>
        </div>
        <style>
          .garage { --gold:#d8c199; flex:1; min-height:0; overflow:auto; color:#f3efe5; background:#151817; font:500 13px/1.3 system-ui,sans-serif; }
          .garage * { box-sizing:border-box; }
          .garage header { height:44px; display:flex; align-items:center; gap:9px; padding:0 16px; background:#131614; border-bottom:1px solid #36372f; }
          .garage header i { color:var(--gold); font:italic 25px/1 Georgia,serif; }
          .garage h2 { margin:0; font:600 12px/1 system-ui,sans-serif; letter-spacing:.21em; text-transform:uppercase; }
          .garage-hero { position:relative; background:#151412; }
          .garage-portrait { display:block; width:100%; aspect-ratio:780/355; object-fit:cover; }
          .garage-badge { position:absolute; inset-block-start:8px; inset-inline-end:8px; }
          .garage main { padding:14px 16px 10px; }
          .garage-model { position:relative; display:block; border-bottom:1px solid #3d4039; }
          .garage-model-row { display:flex; align-items:center; gap:7px; }
          .garage-model > span:first-child,.garage legend { font:600 10px/1.4 system-ui,sans-serif; text-transform:uppercase; letter-spacing:.13em; color:#bcb8a9; }
          .garage-free { display:inline-block; margin-left:6px; padding:1px 6px; border-radius:999px; font-style:normal; font-size:9px; letter-spacing:.1em; color:#18241f; background:#7ce4d2; vertical-align:1px; }
          .garage-free[hidden] { display:none; }
          .garage-model select { appearance:none; display:block; padding:0 28px 4px 0; width:100%; min-width:0; min-height:44px; border:none; border-radius:0; color:#f4eee0; background:transparent; font:normal 29px/1.15 Georgia,serif; }
          .garage-model select option { background:#191d1a; color:#fff; font:16px system-ui; }
          .garage-model::after { content:''; pointer-events:none; position:absolute; right:6px; bottom:20px; width:7px; height:7px; border:solid var(--gold); border-width:0 1.5px 1.5px 0; transform:rotate(45deg); }
          @supports (appearance: base-select) and selector(::picker(select)) {
            .garage-model select, .garage-model select::picker(select) { appearance:base-select; }
            .garage-model select { display:flex; align-items:center; }
            .garage-model select::picker-icon { display:none; }
            .garage-model select::picker(select) { color:#f4eee0; background:#191d1a; border:1px solid #555950; border-radius:6px; }
            .garage-model select option { display:flex; align-items:center; gap:7px; min-block-size:40px; }
            .garage-model select option:is(:hover,:focus-visible) { box-shadow:inset 0 0 0 1px currentColor; }
          }
          .garage fieldset { margin:13px 0 9px; padding:0; border:0; min-width:0; }
          .garage legend { display:block; width:100%; padding:0; }
          .garage legend strong { float:right; color:#ebe6d9; font:500 12px/1.2 system-ui,sans-serif; text-transform:none; letter-spacing:0; }
          .garage-colors { display:flex; justify-content:space-between; }
          .garage-swatch { position:relative; display:grid; place-items:center; width:44px; height:44px; cursor:pointer; }
          .garage-swatch[hidden] { display:none; }
          .garage-own i { border:2px dashed var(--gold); }
          .garage-swatch input { position:absolute; inset:0; opacity:0; margin:0; width:100%; height:100%; cursor:pointer; }
          .garage-swatch i { width:22px; height:22px; border-radius:50%; background:linear-gradient(155deg,#ffffff55,transparent 48%,#0003),var(--paint); box-shadow:inset 0 0 0 1px #ffffff38; }
          .garage-swatch input:checked+i { outline:1px solid var(--gold); outline-offset:4px; }
          .garage-swatch input:focus-visible+i,.garage :is(select,button):focus-visible { outline:2px solid white; outline-offset:3px; }
          .garage-call { width:100%; min-height:46px; color:#201f19; background:linear-gradient(110deg,#efe3c9,#d8c39b); border:1px solid #f7ebd355; border-radius:5px; display:flex; align-items:center; justify-content:space-between; padding:0 15px; font:650 14px/1 system-ui,sans-serif; cursor:pointer; }
          .garage-call b { font:400 22px/1 system-ui; }
          .garage-call:disabled { opacity:.62; }
          .garage output { display:block; color:#e3d6bb; font-size:12px; }
          .garage-rims:not([hidden]) { display:flex; align-items:center; gap:8px; margin:-6px 0 6px; min-height:36px; color:var(--gold); cursor:pointer; }
          .garage-rims input { accent-color:#bd8951; width:17px; height:17px; }
          .garage-shelf { margin-block:12px; color:var(--gold); }
          .garage-shelf summary { cursor:pointer; padding-block:8px; }
          .garage-shelf button { display:flex; gap:10px; align-items:center; width:100%; min-height:44px; background:none; border:0; border-bottom:1px solid #ffffff1f; padding:5px 0; color:#eeeae2; text-align:left; cursor:pointer; }
          .garage-shelf img { width:86px; border-radius:4px; }
          .garage output:not(:empty) { margin-top:8px; }
        </style>`
      const model = container.querySelector('select')!
      const freeBadge = container.querySelector<HTMLElement>('.garage-free')!
      const colors = container.querySelector('fieldset')!
      const chips = colors.querySelector('.garage-colors')!
      const finish = colors.querySelector('strong')!
      const portrait = container.querySelector<HTMLImageElement>('.garage-portrait')!
      const icon = container.querySelector<HTMLImageElement>('.garage-icon')!
      const badge = container.querySelector<HTMLImageElement>('.garage-badge')!
      const rims = container.querySelector<HTMLLabelElement>('.garage-rims')!
      const bronze = rims.querySelector('input')!
      const shelf = container.querySelector('details')!
      const collection = shelf.querySelector('div')!
      const button = container.querySelector('button')!
      const action = button.querySelector('span')!
      const status = container.querySelector('output')!
      const richOptions = CSS.supports('appearance: base-select') && CSS.supports('selector(::picker(select))')
      const count = container.querySelector('.garage-count')!
      const options = new Map<string, { option: HTMLOptionElement; name: Text }>()
      function addModel(id: string, label: string) {
        const option = new Option('', id)
        const brand = richOptions ? brandForCar(id) : null
        if (brand) {
          const mark = new Image(18, 18)
          mark.className = 'car-brand-mark'
          mark.alt = ''
          mark.loading = 'lazy'
          mark.src = brand.iconUrl
          option.append(mark)
        }
        const name = document.createTextNode(label)
        option.append(name)
        options.set(id, { option, name })
        model.add(option)
      }
      for (const [id, label] of Object.entries(models)) addModel(id, label)
      for (const key of Object.keys(carColors) as CarChoice['color'][]) {
        const label = document.createElement('label')
        label.className = 'garage-swatch'
        label.style.setProperty('--paint', finishes[key].chip)
        label.title = finishes[key].name
        const radio = document.createElement('input')
        radio.type = 'radio'
        radio.name = 'valet-finish'
        radio.setAttribute('aria-label', key)
        radio.checked = choice.color === key
        radio.onchange = () => { ctx?.sfx('tap'); choice.color = key; delete choice.respray; updateVehicle() }
        label.append(radio, document.createElement('i'))
        chips.append(label)
      }
      const colorRadios = [...chips.querySelectorAll('input')]
      const own = document.createElement('label')
      own.className = 'garage-swatch garage-own'
      own.title = 'Your paint'
      own.innerHTML = '<input type="radio" name="valet-finish" aria-label="Your paint"><i></i>'
      const ownRadio = own.querySelector('input')!
      chips.append(own)
      const glass = document.createElement('label')
      glass.className = 'garage-swatch'
      glass.title = 'Sea Glass pearl'
      glass.style.setProperty('--paint', SEA_GLASS.colour)
      glass.innerHTML = '<input type="radio" name="valet-finish" aria-label="Sea Glass pearl"><i></i>'
      const glassRadio = glass.querySelector('input')!
      chips.append(glass)
      const mine = () => owned().find((c) => c.model === choice.model) ?? null
      /** A bought car comes out in the paint it was bought in; any other in the colour picked here. */
      const wearOwn = () => {
        const paint = mine()?.respray
        if (paint) choice.respray = paint
        else delete choice.respray
      }
      // Only the reward swatch assigns this exact object. An independently
      // bought finish of the same colour belongs to its owner after a reset.
      const dropLockedPaint = () => {
        if (!prizes?.clean && choice.respray === SEA_GLASS) wearOwn()
      }
      const updateVehicle = () => {
        dropLockedPaint()
        const paint = finishes[choice.color], bought = mine(), worn = choice.respray
        const brand = brandForCar(choice.model)
        setBrandMark(icon, brand?.iconUrl)
        setBrandMark(badge, brand?.badgeUrl)
        const name = worn ? `Your paint${paintName(worn) ? ` · ${paintName(worn)}` : ''}` : paint.name
        glass.hidden = !prizes?.clean
        glassRadio.checked = !glass.hidden && worn?.colour === SEA_GLASS.colour && worn.finish === SEA_GLASS.finish
        finish.textContent = glassRadio.checked ? glass.title : name
        rims.hidden = !prizes?.bronze || choice.model === 'scooter'
        if (rims.hidden) delete choice.rims
        bronze.checked = choice.rims === 'bronze'
        own.hidden = !bought?.respray
        own.style.setProperty('--paint', bought?.respray?.colour || paint.chip)
        for (const r of colorRadios) r.checked = !worn && r.getAttribute('aria-label') === choice.color
        ownRadio.checked = !!worn && !glassRadio.checked
        freeBadge.textContent = bought ? 'Owned' : 'Free'
        freeBadge.hidden = !bought && !freeValetModels.includes(choice.model)
        // Use the garnet studio shot as a paint mask. The neutral tones
        // (glass, tyres and studio lights) pass unchanged through the matrix.
        const preview = glassRadio.checked ? 'Red' : choice.color
        const picture = portraitOf(choice.model, preview, worn?.colour)
        portrait.src = picture.url
        portrait.style.filter = glassRadio.checked ? 'url(#valet-sea-glass)' : picture.filter
        portrait.alt = `${models[choice.model]} in ${finish.textContent}`
        status.value = ''
      }
      glassRadio.onchange = () => { ctx.sfx('tap'); choice.respray = SEA_GLASS; updateVehicle() }
      bronze.onchange = () => {
        if (bronze.checked && prizes?.bronze) choice.rims = 'bronze'
        else delete choice.rims
        ctx.sfx('tap')
      }
      ownRadio.onchange = () => { ctx?.sfx('tap'); wearOwn(); updateVehicle() }
      model.onchange = () => { ctx?.sfx('tap'); choice.model = model.value as CarChoice['model']; wearOwn(); updateVehicle() }
      /** What was bought since the app was last looked at: the list marks it, and the car picked puts its paint on. */
      let busy = false
      let known = '', knownRep = -1, knownGlass = false, knownBronze = false
      const showOwned = () => {
        const cars = owned(), now = JSON.stringify(cars)
        if (now === known && knownRep === (prizes?.rep ?? 0) && knownGlass === !!prizes?.clean && knownBronze === !!prizes?.bronze) return
        knownRep = prizes?.rep ?? 0
        knownGlass = !!prizes?.clean
        knownBronze = !!prizes?.bronze
        const before = known ? (JSON.parse(known) as OwnedCarRecord[]) : null
        known = now
        // BayOS caches the mounted app. Add or retire only the earned models
        // when another tab changes the collection, leaving test drives alone.
        for (const id of earnedStarters) {
          const earned = cars.some(c => c.model === id)
          if (earned && !options.has(id)) {
            models[id] = STARTERS[id].name
            addModel(id, models[id])
          } else if (!earned && options.has(id)) {
            options.get(id)!.option.remove()
            options.delete(id)
            delete models[id]
          }
        }
        count.textContent = String(options.size)
        if (!options.has(choice.model)) { choice.model = 'saloon'; wearOwn() }
        model.value = choice.model
        collection.replaceChildren()
        shelf.hidden = !cars.length && !knownRep
        shelf.querySelector('summary')!.textContent = 'Collection  ·  ' + cars.length + ' owned' + (knownRep ? '  ·  ' + knownRep + ' rep' : '')
        for (const car of cars) {
          if (!Object.hasOwn(models, car.model)) continue
          const id = car.model as CarChoice['model']
          const row = document.createElement('button')
          row.type = 'button'
          row.disabled = busy
          const img = document.createElement('img')
          img.loading = 'lazy'
          img.alt = ''
          const picture = portraitOf(id, 'Red', car.respray?.colour)
          img.src = picture.url
          img.style.filter = picture.filter
          row.append(img, document.createTextNode(models[id]))
          row.onclick = () => { model.value = id; choice.model = id; wearOwn(); updateVehicle(); model.focus() }
          collection.append(row)
        }
        if (prizes?.clean || prizes?.bronze) {
          const list = document.createElement('p')
          list.textContent = [prizes.clean && 'Sea Glass pearl', prizes.bronze && 'Bronze twin spokes'].filter(Boolean).join('  ·  ')
          collection.append(list)
        }
        for (const [id, label] of Object.entries(models)) {
          options.get(id)!.name.data = `${label}${cars.some((c) => c.model === id) ? ' · Owned' : ''}`
        }
        // A service coat survives a first mount. The default gift paint,
        // however, must yield to a matching purchase in the collection.
        const defaults = isStarter(choice.model) ? starterPaint(choice.model) : null
        const gift = defaults && choice.respray?.finish === defaults.finish && choice.respray.colour === defaults.colour
        if (before ? JSON.stringify(before.find(c => c.model === choice.model) ?? null) !== JSON.stringify(mine()) : !choice.respray || gift) wearOwn()
        updateVehicle()
      }
      showOwned()
      const setBusy = (value: boolean) => {
        busy = model.disabled = colors.disabled = bronze.disabled = value
        for (const row of collection.querySelectorAll('button')) row.disabled = value
      }
      const refresh = () => {
        const reason = unavailable()
        const disabled = busy || !!reason
        if (button.disabled !== disabled) button.disabled = disabled
        const label = busy ? 'Requesting…' : reason ?? 'Request vehicle'
        if (action.textContent !== label) action.textContent = label
      }
      button.onclick = async () => {
        if (busy || unavailable()) return
        ctx?.sfx('tap')
        showOwned()
        dropLockedPaint()
        setBusy(true)
        status.value = ''
        refresh()
        try {
          const ok = await summon()
          ctx?.sfx(ok ? 'order' : 'spill')
          status.value = ok ? 'Your vehicle is parked nearby.' : 'Couldn’t deliver your vehicle. Try again.'
        } catch {
          ctx?.sfx('spill')
          status.value = 'Delivery failed. Try again.'
        } finally {
          setBusy(false)
          refresh()
        }
      }
      const look = () => { showOwned(); refresh() }
      return { onShow: look, onTick: look }
    },
  }
}
