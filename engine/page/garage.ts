// The player's quick-summon choice lives for the current realm session.
import type { PhoneApp } from './phone.ts'
import { carColors, carModels, type CarChoice } from './summon.ts'

export function createGarageApp(choice: CarChoice, summon: () => Promise<unknown>, unavailable: () => string | null): PhoneApp {
  return {
    id: 'garage', name: 'Garage', accent: '#315e69', order: 20,
    iconSvg: '<svg viewBox="0 0 24 24" width="29" height="29" fill="none" stroke="white" stroke-width="1.6" stroke-linejoin="round"><path d="m3 10 9-6 9 6v10H3z"/><path d="m6 15 2-4h8l2 4v3H6zM6 15h12"/></svg>',
    mount(container) {
      container.innerHTML = `
        <div class="garage">
          <h2>Garage</h2>
          <label>Model<select name="model"></select></label>
          <label>Color<select name="color"></select></label>
          <button type="button">Summon car</button>
          <output aria-live="polite"></output>
        </div>
        <style>
          .garage { flex:1; min-height:0; overflow:auto; padding:16px; color:#f4f8f7; background:#17272c; font:500 14px/1.35 system-ui,sans-serif; }
          .garage h2 { margin:0 0 14px; font-size:23px; }
          .garage label { display:block; margin-bottom:12px; }
          .garage select,.garage button { box-sizing:border-box; display:block; width:100%; min-height:44px; border-radius:8px; font:inherit; }
          .garage select { margin-top:4px; padding:0 10px; color:#fff; background:#223a41; border:1px solid #719096; }
          .garage button { border:0; background:#a8ead4; color:#112b25; font-weight:700; }
          .garage button:disabled { background:#b7c3bf; }
          .garage output { display:block; margin-top:10px; }
        </style>`
      const model = container.querySelector<HTMLSelectElement>('[name=model]')!
      const color = container.querySelector<HTMLSelectElement>('[name=color]')!
      const button = container.querySelector('button')!
      const status = container.querySelector('output')!
      for (const [id, label] of Object.entries(carModels)) model.add(new Option(label, id))
      for (const label of Object.keys(carColors)) color.add(new Option(label))
      model.value = choice.model
      color.value = choice.color
      const select = () => {
        choice.model = model.value as CarChoice['model']
        choice.color = color.value as CarChoice['color']
        status.value = ''
      }
      model.onchange = color.onchange = select
      let busy = false
      const refresh = () => {
        const reason = unavailable()
        const disabled = busy || !!reason
        if (button.disabled !== disabled) button.disabled = disabled
        const label = busy ? 'Delivering…' : reason ?? 'Summon car'
        if (button.textContent !== label) button.textContent = label
      }
      button.onclick = async () => {
        if (busy || unavailable()) return
        busy = model.disabled = color.disabled = true
        status.value = ''
        refresh()
        try {
          status.value = await summon() ? 'Your car is parked nearby.' : 'Car unavailable here. Try again near a clear street.'
        } catch {
          status.value = 'Delivery failed. Try again.'
        } finally {
          busy = model.disabled = color.disabled = false
          refresh()
        }
      }
      return { onShow: refresh, onTick: refresh }
    },
  }
}
