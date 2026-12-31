// The script of the page that playback.ts writes. It goes into the file with its types taken off, so it imports only types.
// The first functions have no page in them: kits/test/motion-lab.mjs calls them.
import type { Playback, Shot } from './playback.ts'

type Side = Playback['sides'][number]
/** `shot` was recorded at `tick`. `held`: that was before the time shown, and this run has no sample for it. */
export interface Shown { shot: Shot; tick: number; held: boolean }

/** What one side shows at a tick. A missing sample is null when standing still, and the last picture, marked as held, while playing. */
export function shownAt({ shots, length }: Side, from: number, tick: number, playing: boolean): Shown | null {
  const exact = shots[tick - from]
  if (exact) return { shot: exact, tick, held: false }
  if (!playing || tick >= length) return null
  for (let i = tick - 1; i >= from; i--) {
    const shot = shots[i - from]
    if (shot) return { shot, tick: i, held: true }
  }
  return null
}

/** Keep sampling status outside the take details that can be clipped on short screens. */
export function sampleLabel(shown: Shown | null, fps: number) {
  if (!shown) return 'No sample'
  return shown.held ? 'Held from ' + (shown.tick / fps).toFixed(3) + ' s' : 'Frame ' + shown.shot.frame
}

/** The tick that a clock is at after `ms` of playing. */
export const tickAfter = (start: number, ms: number, speed: number, fps: number) => start + Math.floor(ms * speed * fps / 1000 + 1e-6)

/** What to jump to: the candidate's earliest finding, else the baseline's. */
export function firstFinding({ sides }: Playback) {
  const row = sides[1].findings.length ? 1 : 0
  return sides[row].findings.length ? { row, finding: sides[row].findings[0] } : null
}

/** Opens this comparison again at a tick. The values are run IDs, numbers and a camera's name, so nothing needs quoting. */
export const reopen = ({ request: { focus, ...rest }, fps }: Playback, tick: number) =>
  'node scripts/motion-lab.ts motion_play \'' + JSON.stringify({ ...rest, ...focus !== 'body' && { focus }, time: tick / fps }) + '\''

/** Where the road's marks are in one view (pixels). They stand still in the world, 10 cm apart, so a shoe that holds its place stays beside its own. */
export function roadMarks({ tile }: Playback, yaw: number, [x, z]: [number, number]): { x: number; long: boolean }[] {
  const turn = yaw * Math.PI / 180, middle = x * Math.cos(turn) + z * Math.sin(turn), reach = tile.w / 2 / tile.scale
  const marks: { x: number; long: boolean }[] = []
  for (let n = Math.ceil(middle - reach); n <= middle + reach; n++) marks.push({ x: tile.ox - tile.scale * (n - middle), long: n % 5 === 0 })
  return marks
}

/** The tread's allowance under the road (doctor.mjs `sole sink`). */
export const SINK_CM = 1.5

interface Mark { tick: number; note: string }

function open(data: Playback) {
  const { fps, from, to, tile, views, sides } = data
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
  const make = (tag: string, text = '', className = '') => Object.assign(document.createElement(tag), { textContent: text, className })
  const seconds = (tick: number) => (tick / fps).toFixed(3) + ' s'
  const inside = (tick: number) => tick >= from && tick < to

  const pictures = sides.map(side => side.shots.map(shot => shot && Object.assign(new Image(), { src: 'data:image/jpeg;base64,' + shot.jpeg })))
  let tick = data.open, speed = 1, playing = false, began = 0, start = tick

  const store = 'motion-lab ' + data.request.baseline + ' ' + data.request.candidate
  let marks: Mark[] = []
  try { marks = JSON.parse(localStorage.getItem(store) ?? '[]') } catch { /* A page with no storage keeps its marks until it is closed. */ }
  const keep = () => { try { localStorage.setItem(store, JSON.stringify(marks)) } catch { /* As above. */ } }

  $('title').textContent = data.scenario + ' · seed ' + data.seed
  $('range').textContent = to - from === data.length ? 'Whole run, ' + seconds(data.length)
    : 'Part of the run: ' + seconds(from) + ' to ' + seconds(to) + ' of ' + seconds(data.length)
  document.title = 'Motion · ' + data.scenario

  const rows = sides.map((side, row) => {
    const box = make('section', '', 'side'), head = make('header'), stage = make('div', '', 'stage'), canvas = document.createElement('canvas')
    const sample = make('span', '', 'sample'), state = make('span', '', 'state'), missing = make('p', '', 'missing')
    head.append(make('b', (row ? 'B ' : 'A ') + side.name), make('span', side.rig + ' · ' + side.fps + ' Hz · ' + side.commit, 'rig'), sample, state)
    stage.append(canvas, missing)
    box.append(head, stage)
    $('sides').append(box)
    return { canvas, sample, state, missing }
  })

  function drawSide(row: number) {
    const { canvas, sample, state, missing } = rows[row], side = sides[row]
    const W = tile.w * views.length, zoom = Math.max(1, canvas.clientWidth * devicePixelRatio / W)
    if (canvas.width !== Math.round(W * zoom)) { canvas.width = Math.round(W * zoom); canvas.height = Math.round(tile.h * zoom) }
    const g = canvas.getContext('2d')!
    g.setTransform(zoom, 0, 0, zoom, 0, 0)
    g.fillStyle = '#d2dce4'
    g.fillRect(0, 0, W, tile.h)
    const shown = shownAt(side, from, tick, playing)
    missing.hidden = !!shown
    if (shown) {
      const { shot } = shown
      g.drawImage(pictures[row][shown.tick - from]!, 0, 0, W, tile.h)
      for (const [v, { yaw, name }] of views.entries()) {
        g.save()
        g.beginPath(); g.rect(v * tile.w, 0, tile.w, tile.h); g.clip()
        g.translate(v * tile.w, 0)
        g.fillStyle = '#536779'
        g.fillRect(0, tile.oy, tile.w, 1)
        for (const mark of roadMarks(data, yaw, data.roots[shown.tick - from])) g.fillRect(mark.x - 0.5, tile.oy, 1, mark.long ? 12 : 5)
        for (const [k, dot] of shot.dots[v].entries()) {
          g.fillStyle = shot.cm[k] < -SINK_CM ? '#e73719' : '#007a83'
          g.beginPath(); g.arc(dot.x, dot.y, 3, 0, 7); g.fill()
        }
        g.fillStyle = '#29394b'
        g.font = '600 11px system-ui, sans-serif'
        g.fillText(name + ' ' + yaw + '°', 8, 16)
        if (v) g.fillRect(0, 0, 1, tile.h)
        g.restore()
      }
    } else {
      missing.textContent = tick >= side.length ? 'This run ended at ' + seconds(side.length)
        : 'No sample at ' + seconds(tick) + '. This run has ' + side.fps + ' a second.'
    }
    const flagged = shown && side.findings.filter(f => f.tick === shown.tick).map(f => f.symptom).join(', ')
    sample.textContent = sampleLabel(shown, fps)
    sample.classList.toggle('held', !shown || shown.held)
    state.textContent = !shown ? '' : shown.shot.take + ' at ' + shown.shot.clipTime.toFixed(2) + ' s · L ' + shown.shot.cm[0].toFixed(1) + ' R ' + shown.shot.cm[1].toFixed(1) + ' cm'
      + (flagged ? ' · ' + flagged : '')
    state.classList.toggle('flagged', !!flagged)
  }

  const lanes = $<HTMLCanvasElement>('lanes')
  function drawLanes() {
    const width = lanes.clientWidth, height = lanes.clientHeight, dpr = devicePixelRatio
    if (lanes.width !== Math.round(width * dpr)) { lanes.width = Math.round(width * dpr); lanes.height = Math.round(height * dpr) }
    const g = lanes.getContext('2d')!, step = width / (to - from), at = (t: number) => (t - from) * step
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, width, height)
    for (const [row, side] of sides.entries()) {
      const y = 12 + row * 14
      g.fillStyle = '#6f8aa3'
      side.shots.forEach((shot, i) => { if (shot) g.fillRect(i * step, y, Math.max(1, step - 1), 10) })
      g.fillStyle = '#ff6a4d'
      for (const f of side.findings) if (inside(f.tick)) g.fillRect(at(f.tick), y - 2, Math.max(3, step), 14)
    }
    g.fillStyle = '#ffd24d'
    for (const mark of marks) if (inside(mark.tick)) g.fillRect(at(mark.tick), 0, Math.max(3, step), 8)
    g.fillStyle = '#fff'
    g.fillRect(at(tick) + step / 2 - 1, 0, 2, height)
  }

  function draw() {
    rows.forEach((_, row) => drawSide(row))
    drawLanes()
    $('time').textContent = seconds(tick)
    $('command').textContent = reopen(data, tick)
    $('play').textContent = playing ? 'Pause' : 'Play'
    lanes.setAttribute('aria-valuenow', String(tick))
    lanes.setAttribute('aria-valuetext', seconds(tick))
  }
  const restart = () => { start = tick; began = performance.now() }
  function go(to_: number) { playing = false; tick = Math.max(from, Math.min(to - 1, to_)); draw() }
  function frame(now: number) {
    if (!playing) return
    const next = tickAfter(start, Math.max(0, now - began), speed, fps)
    if (next >= to - 1) return go(to - 1)
    if (next !== tick) { tick = next; draw() }
    requestAnimationFrame(frame)
  }
  function toggle() {
    if (playing) return go(tick)
    if (tick >= to - 1) tick = from
    playing = true
    restart()
    draw()
    requestAnimationFrame(frame)
  }
  function setSpeed(value: number) {
    speed = value
    restart()
    for (const button of document.querySelectorAll<HTMLElement>('[data-speed]')) button.setAttribute('aria-pressed', String(Number(button.dataset.speed) === value))
  }

  const first = firstFinding(data)
  function jump() { if (first && inside(first.finding.tick)) go(first.finding.tick) }

  /** A line that jumps to its tick, or gives the command that draws it when this file does not reach that far. */
  function line(at: number, text: string) {
    const item = make('li'), button = make('button', seconds(at))
    button.onclick = () => go(at)
    item.append(inside(at) ? button : make('b', seconds(at)), make('span', text))
    if (!inside(at)) item.append(make('code', reopen(data, at)))
    return item
  }
  for (const { f, row } of sides.flatMap((side, row) => side.findings.map(f => ({ f, row }))).sort((l, r) => l.f.tick - r.f.tick)) {
    $('findings').append(line(f.tick, (row ? 'B ' : 'A ') + f.symptom + ', ' + f.joint + ', ' + f.value.toFixed(1) + ' ' + f.unit + ' (limit ' + f.limit.toFixed(1) + '), frame ' + f.frame))
  }
  for (const [row, side] of sides.entries()) $('record').append(make('p', (row ? 'B' : 'A') + ', on ' + side.commit), make('code', side.record))
  if (!first) $('findings').append(make('li', 'None in either run. Mark what you see.'))
  $<HTMLButtonElement>('first').disabled = !first || !inside(first.finding.tick)

  function listMarks() {
    $('marks').replaceChildren(...marks.map((mark, i) => {
      const item = line(mark.tick, ''), note = document.createElement('input'), copy = make('button', 'Copy command'), drop = make('button', 'Remove')
      Object.assign(note, { value: mark.note, placeholder: 'What looks wrong' })
      note.setAttribute('aria-label', 'What looks wrong at ' + seconds(mark.tick))
      note.oninput = () => { mark.note = note.value; keep() }
      const code = item.querySelector('code') ?? make('code', reopen(data, mark.tick))
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(code.textContent!); copy.textContent = 'Copied' } catch { getSelection()?.selectAllChildren(code) }
      }
      drop.onclick = () => { marks.splice(i, 1); keep(); listMarks(); draw() }
      item.append(note, copy, drop, code)
      return item
    }))
  }
  function mark() {
    go(tick)
    if (!marks.some(m => m.tick === tick)) marks.push({ tick, note: '' })
    marks.sort((l, r) => l.tick - r.tick)
    keep(); listMarks(); draw()
    $('marks').querySelectorAll('input')[marks.findIndex(m => m.tick === tick)].focus()
  }

  $('play').onclick = toggle
  $('back').onclick = () => go(tick - 1)
  $('next').onclick = () => go(tick + 1)
  $('first').onclick = jump
  $('mark').onclick = mark
  for (const button of document.querySelectorAll<HTMLElement>('[data-speed]')) button.onclick = () => setSpeed(Number(button.dataset.speed))
  const seek = (e: PointerEvent) => { const box = lanes.getBoundingClientRect(); go(from + Math.floor((e.clientX - box.left) / box.width * (to - from))) }
  lanes.onpointerdown = e => { lanes.setPointerCapture(e.pointerId); seek(e) }
  lanes.onpointermove = e => { if (lanes.hasPointerCapture(e.pointerId)) seek(e) }
  lanes.setAttribute('aria-valuemin', String(from))
  lanes.setAttribute('aria-valuemax', String(to - 1))
  const keys: Record<string, () => void> = {
    ' ': toggle, ArrowLeft: () => go(tick - 1), ArrowRight: () => go(tick + 1), Home: () => go(from), End: () => go(to - 1),
    1: () => setSpeed(1), 4: () => setSpeed(0.25), f: jump, m: mark,
  }
  document.addEventListener('keydown', e => {
    if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey || !keys[e.key]) return
    // A button with the focus would also be pressed by the space bar.
    e.preventDefault()
    keys[e.key]()
  })
  addEventListener('resize', draw)
  setSpeed(1)
  listMarks()
  // Every picture is ready before the first play, so none is late.
  void Promise.all(pictures.flat().map(picture => picture?.decode())).then(() => {
    document.body.dataset.ready = 'true'
    draw()
  }, () => { $('range').textContent = 'A picture in this file is damaged. Write it again.' })
}

if (typeof document !== 'undefined') open(JSON.parse(document.getElementById('data')!.textContent!))
