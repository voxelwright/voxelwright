const fallback = document.querySelector('img[alt="The optimized Valor Duelist in the studio."]')
if (!fallback) throw new Error('comparison fallback image missing')
const fallbackBlock = fallback.closest('figure, p') || fallback
const host = document.createElement('div')
host.id = 'duelist'
host.dataset.comparison = 'duelist'
host.setAttribute('contenteditable', 'false')
fallbackBlock.hidden = true
fallbackBlock.after(host)
const root = host.attachShadow({mode:'open'})
root.innerHTML = `
<style>
  :host{display:block;margin:1.5em 0;font:14px/1.4 system-ui}
  header,nav,footer{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  header,footer{justify-content:space-between}
  select,button{font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;padding:5px 8px;cursor:pointer}
  option{color:CanvasText;background:Canvas}
  button[aria-pressed=true]{background:#ffcf55;border-color:#ffcf55;color:#211800}
  nav{margin:10px 0}
  figure{margin:0;position:relative;overflow:hidden;--split:50%;cursor:ew-resize;touch-action:pan-y;user-select:none}
  img{width:100%;display:block;pointer-events:none}
  img+img{position:absolute;inset:0;clip-path:inset(0 calc(100% - var(--split)) 0 0)}
  figure:after{content:'';position:absolute;inset:0 auto 0 var(--split);border-left:2px solid #ffcf55}
  input{width:100%;margin:6px 0 0;accent-color:#e8a820;cursor:ew-resize}
  footer{font-size:13px;font-variant-numeric:tabular-nums}
  :host(:fullscreen){background:#18191b;color:white;padding:12px;box-sizing:border-box;overflow:auto}
  :host(:fullscreen) figure{max-width:calc((100dvh - 185px)*1.6);margin:auto}
</style>
<header><select aria-label="Optimized version"><option value="near">Gameplay</option><option value="show">Inspection</option><option value="traffic">Traffic</option></select>
<button>Full screen</button></header>
<nav aria-label="Camera views"></nav>
<figure></figure>
<input type="range" aria-label="Percentage of original visible" value="50">
<footer><span>Original · 12,324,636</span><span aria-live="polite"></span></footer>`
const get = selector => root.querySelector(selector)
const tier = get('select'), frame = get('figure'), slider = get('input')
const shots = {front:'Front',rear:'Rear',wheel:'Wheel',interior:'Dashboard',climate:'Controls',lamp:'Headlights',look_in:'Window',traffic:'Distance',side:'Profile',zebra:'Reflections'}
const tiers = {
  near: ['802,548', Object.keys(shots)],
  show: ['2,020,641', Object.keys(shots).filter(key => !['traffic','side'].includes(key))],
  traffic: ['182,782', ['traffic','front','rear','side']]
}
const source = key => new URL(key + '.webp', fallback.src).href
let shot = 'front', request = 0
async function display() {
  const id = ++request
  const [count, choices] = tiers[tier.value]
  if (!choices.includes(shot)) shot = choices[0]
  for (const button of get('nav').children) {
    button.hidden = !choices.includes(button.value)
    button.setAttribute('aria-pressed', button.value === shot)
  }
  const status = get('footer span:last-child')
  status.textContent = 'Loading…'
  const label = tier.selectedOptions[0].text
  const pair = [tier.value,'original'].map(key => {
    const image = new Image()
    image.src = source(key + '-' + shot)
    image.alt = (key === 'original' ? 'Original' : label) + ' · ' + shots[shot]
    return image
  })
  try {
    await Promise.all(pair.map(image => image.decode()))
    if (id !== request) return
    frame.replaceChildren(...pair)
    status.textContent = label + ' · ' + count
  } catch {
    if (id === request) {
      frame.replaceChildren()
      status.textContent = 'Images unavailable. Select a view to retry.'
    }
  }
}
for (const [key, name] of Object.entries(shots)) {
  const button = document.createElement('button')
  button.textContent = name
  button.value = key
  button.onclick = () => { shot = key; display() }
  get('nav').append(button)
}
tier.onchange = display
slider.oninput = () => frame.style.setProperty('--split', slider.value + '%')
function drag(event) {
  const box = frame.getBoundingClientRect()
  slider.value = 100 * (event.clientX - box.left) / box.width
  slider.oninput()
}
frame.onpointerdown = event => {
  frame.setPointerCapture(event.pointerId)
  drag(event)
}
frame.onpointermove = event => {
  if (frame.hasPointerCapture(event.pointerId)) drag(event)
}
const expand = get('header button')
expand.hidden = !document.fullscreenEnabled
expand.onclick = () => document.fullscreenElement ? document.exitFullscreen() : host.requestFullscreen()
document.addEventListener('fullscreenchange', () => {
  expand.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen'
})
display()
