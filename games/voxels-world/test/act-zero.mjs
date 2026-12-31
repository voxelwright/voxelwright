// Act 0 as played. The WebGPU check in sf-act-zero.mjs drives the loaded city.
import { buildingQuery } from '../../../engine/test/style-c-anchors.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startOpening, afterOpening } from '../places/sf/intro/opening.ts'
import { BARRIER_M, BOOST_CALL_MS, BayRun, CLEAR_S, FORK_M, OPENING_M, OPENING_SPEED, PINNED_S, STALLED_S, TORO, bridgeBarricade, downtownRoute, exitMarker, seesCar } from '../places/sf/intro/act-zero.ts'
import { LOOSE } from '../../../engine/page/racing/pursuit-breakers.ts'
import { M } from '../places/sf/intro/chase.ts'
import { packLivery, LIVERY_BLANK_PLATES, LIVERY_BARE_MOUNTS, LIVERY_GRILLE_SHIFT } from '../../../engine/page/hero-livery.ts'
import { drivingPrompt } from '../places/sf/intro/run-ui.ts'
import { createScanner, LINES, localSpeech } from '../places/sf/intro/radio.ts'
import { BAY_DAWN_SKY } from '../../../engine/page/style.ts'
import { GARAGE_SITES } from '../places/sf/garage-sites.ts'

test('solo start, interrupted game, return, opt-out and explicit replay', () => {
  const open = (q, saved, seen = false) => startOpening(new URLSearchParams(q), saved, seen, true, true)
  for (const windows of [true, false]) assert.ok(!open(buildingQuery('', windows)), 'opening chase must leave the building camera alone')
  assert.ok(open(''))
  assert.ok(open('', { state: 'unseen' }, true))
  assert.ok(!open('', null, true))
  for (const saved of [{ state: 'completed' }, { state: 'skipped', stage: 'hide' }]) {
    assert.ok(!open('', saved))
    assert.ok(open('intro=1', saved))
    for (const place of ['realm=demo', 'shared=1', 'join=room', 'scenario=hill']) assert.ok(!open(place + '&intro=1', saved))
  }
  for (const q of ['at=1,2,3', 'intro=0', 'first=0', 'll=1,2', 'scenario=hill', 'shared=1', 'delivery=1', 'arrival=1', 'intro=1&join=room']) assert.ok(!open(q), q)
  assert.equal(afterOpening('https://example.org/sf?intro=1&route=101&sound=0#test'), 'https://example.org/sf?sound=0#test')
})

test('the opening is off: no visit starts it unasked, only an explicit ask does (owner, 2026-12-23)', () => {
  for (const publicGame of [true, false]) for (const [saved, seen] of [[null, false], [null, true], [{ state: 'unseen' }, true], [{ state: 'completed' }, true]]) {
    const open = (q) => startOpening(new URLSearchParams(q), saved, seen, publicGame)
    for (const q of ['', 'hour=14', 'debug=1', 'at=1,2,3', 'intro=0']) assert.ok(!open(q), `"${q}" ${JSON.stringify(saved)}`)
    assert.ok(open('intro=1'), 'the settings\' "Play the intro" still plays it')
    assert.ok(!open('intro=1&join=room'))
  }
})

test('the westbound lane leads to Fremont Street without reaching the freeway interchange', () => {
  const route = downtownRoute(), p = route.spot(OPENING_M * M)
  assert.ok(p.dx < 0 && p.dz > 0 && p.layer === 2 && p.lanes === 5)
  assert.equal(Math.round(OPENING_SPEED / M / 0.44704), 95)
  const react = (BARRIER_M - OPENING_M) * M / OPENING_SPEED
  assert.ok(react >= 3 && react < 4, 'visible barricade with room to choose a lane')
  assert.equal(TORO.model, 'toro_furia_60')
  assert.equal(TORO.respray.finish, 1)
  assert.ok(route.length / M - FORK_M > 714 && route.length / M - FORK_M < 740)
  assert.deepEqual([route.x.at(-1), route.z.at(-1)], [533259, 674673])
  assert.equal(route.spot(3940 * M).layer, 2, 'stay on the physical deck after the graph changes layer early')
})

test('the bridge has breakable timber, striped cones, and an open way through', () => {
  const route = downtownRoute(), p = route.spot(BARRIER_M * M)
  const data = bridgeBarricade(route, () => 600)
  let timber = 0, cones = 0, right = -Infinity
  for (let i = 0; i < data.length; i += 7) {
    const [x, x1, y, y1, z, z1, k] = data.subarray(i, i + 7)
    assert.ok(x1 > x && y1 > y && y >= 600 && z1 > z)
    if ((k & 15) === 10) timber++
    if (k >> 8 === 39) cones++
    right = Math.max(right, -p.dz * (x - p.x) + p.dx * (z - p.z))
  }
  assert.ok(timber > 0 && cones >= 4)
  assert.ok(right < 30 && right > 0)
  // Exit chevrons guide the right lane into the Downtown ramp without blocking the road.
  const guide = exitMarker(route, () => 600)
  assert.ok(guide.length >= 7 * 24)
  for (let i = 0; i < guide.length; i += 7) {
    assert.ok((guide[i + 6] & LOOSE) !== 0, 'exit chevron cells must be breakable (LOOSE)')
  }
  // Dawn sky keeps balanced Rayleigh R/G so the horizon never shifts green (#1972).
  assert.ok(BAY_DAWN_SKY.rayleighScale[0] >= BAY_DAWN_SKY.rayleighScale[1] * 0.75, 'BAY_DAWN_SKY red Rayleigh must not be crushed far below green')
  assert.ok(BAY_DAWN_SKY.visibleSkyGain >= 0.35, 'BAY_DAWN_SKY must not crush the western sky to midnight navy')
})

test('sight respects the car heading, range, other decks and walls that open', () => {
  const cop = { x: 0, y: 5, z: 0, heading: 0 }, car = [850, 5, 0]
  const air = () => false
  assert.ok(seesCar(cop, car, air))
  for (let lo = 200; lo < 210; ++lo) {
    assert.ok(!seesCar(cop, car, x => x === lo || x === lo + 1), 'two-cell wall at ' + lo)
  }
  assert.ok(!seesCar(cop, car, x => x > 400 && x < 410))
  // A low curb or bumper-height obstacle does not blind a cruiser; a full building wall does.
  assert.ok(seesCar(cop, car, (x, y) => x > 400 && x < 410 && y <= 14))
  assert.ok(!seesCar(cop, car, (x, y) => x > 400 && x < 410 && y <= 24))
  assert.ok(!seesCar(cop, [-850, 5, 0], air))
  assert.ok(seesCar(cop, [-190, 5, 0], air))
  assert.ok(!seesCar(cop, [50, 86, 0], air))
  assert.ok(!seesCar(cop, [1850, 5, 0], air))
})

const frame = { onAir: false, downtown: false, seen: true, nearest: 28, speed: 24, boosted: false, wreck: false }
function play(from) {
  const cues = [], run = new BayRun(kind => cues.push(kind), from)
  const step = (frames, patch = {}) => { for (let i = 0; i < frames; i++) run.tick(0.1, { ...frame, ...patch }) }
  return { run, cues, step }
}

test('the bridge cannot auto-clear, boost reacts once and regaining sight resets search', () => {
  const { run, cues, step } = play()
  step(600, { seen: false, nearest: Infinity })
  assert.equal(run.scene, 'bridge')
  step(1, { downtown: true })
  assert.equal(run.scene, 'boost')
  step(50, { boosted: true })
  assert.equal(run.scene, 'hide')
  step(260)
  step(60, { seen: false })
  assert.ok(run.lost > 5)
  step(1)
  assert.equal(run.lost, 0)
  step(CLEAR_S * 10 - 1, { seen: false })
  assert.equal(run.scene, 'hide')
  step(5, { seen: false })
  assert.equal(run.scene, 'garage')
  assert.deepEqual(cues, ['call', 'boost', 'hide', 'hot', 'lost', 'lost', 'clear'])
})

test('a moment out of sight in the open street does not tell the driver to stay low', () => {
  const { run, step } = play()
  step(1, { downtown: true })
  step(50, { boosted: true })
  step(10)
  assert.equal(run.scene, 'hide')
  // As on Mission Street with Mack still talking: out of the cruisers' view for 1.8 s between two sightings.
  const says = []
  for (let i = 0; i < 18; i++) { step(1, { seen: false, onAir: true }); says.push(drivingPrompt(run, 0, 0, 'keyboard')[0]) }
  step(1)
  assert.deepEqual([...new Set(says)], ['Break line of sight'])
  step(30, { seen: false, onAir: true })
  assert.equal(drivingPrompt(run, 0, 0, 'keyboard')[0], 'Out of sight')
})

test('on the way to Mack the prompt names the street, and the door only near it', () => {
  const { run, step } = play(), site = GARAGE_SITES.find(g => g.id === 'avenue-body-shop')
  step(1, { downtown: true })
  step(50, { boosted: true })
  step(CLEAR_S * 10 + 5, { seen: false })
  assert.equal(run.scene, 'garage')
  const says = (dx) => { step(1, { seen: false, nearest: Infinity, at: [site.x + dx, site.z] }); return drivingPrompt(run, 0, 0, 'keyboard')[1] }
  assert.match(says(1900), /Follow the map to South Van Ness/)
  assert.match(says(-60), /Pull into Avenue Body Shop/)
})

test('the quiet drive to Mack is cut once the car is a few blocks clear', () => {
  const cleared = (patch) => { const p = play(); p.step(1, { downtown: true }); p.step(50, { boosted: true }); p.step(CLEAR_S * 10 + 5, { seen: false, ...patch }); assert.equal(p.run.scene, 'garage'); return p }
  const far = [52900, 67374], calm = { seen: false, nearest: Infinity }
  const go = cleared({ at: far })
  go.step(60, { ...calm, at: [far[0] - 200, far[1]] }); assert.equal(go.run.cut, false, 'not yet a few blocks away')
  go.step(1, { ...calm, onAir: true, at: [far[0] - 260, far[1]] }); assert.equal(go.run.cut, false, 'not over the all-clear')
  go.step(1, { ...calm, at: [far[0] - 260, far[1]] }); assert.equal(go.run.cut, true)
  const stuck = cleared({ at: far })
  stuck.step(390, { ...calm, at: far }); assert.equal(stuck.run.cut, false)
  stuck.step(15, { ...calm, at: far }); assert.equal(stuck.run.cut, true, 'a locked street does not hold it')
  const near = cleared({ at: [51292, 69600] })
  near.step(600, { ...calm, at: [51292, 69600] }); assert.equal(near.run.cut, false, 'already at the bay')
})

test('a cruiser alongside does not take the boost off the screen where it is taught', () => {
  const { run, step } = play()
  step(1, { downtown: true })
  run.press = { stage: 'flank', side: 1 }
  const [head, detail] = drivingPrompt(run, 0, 0, 'keyboard')
  assert.match(head, /^Hold /)
  assert.match(detail, /cruiser on your right/)
  // What cannot be boosted out of is still said first, and once the boost is learnt a cruiser is news again.
  run.press = { stage: 'box', side: 1 }
  assert.equal(drivingPrompt(run, 0, 0, 'keyboard')[0], 'Boxing you in')
  run.press = { stage: 'flank', side: 1 }
  step(1, { boosted: true })
  assert.equal(drivingPrompt(run, 0, 0, 'keyboard')[0], 'Cruiser on your right')
})

test('a slow cruiser on the ramp is called, with the side to pass it on', () => {
  const { run } = play()
  const down = () => drivingPrompt(run, 3500, 500, 'keyboard').join(' ')
  assert.match(down(), /Follow the bend/)
  run.slowAhead = true
  assert.match(down(), /cruiser ahead Pass on the right/)
  // One alongside comes first.
  run.press = { stage: 'flank', side: -1 }
  assert.match(down(), /Cruiser on your left/)
})

test('mounted pad prompts use the throttle trigger and face button for boost', () => {
  const { run, step } = play()
  assert.match(drivingPrompt(run, OPENING_M, 800, 'pad')[0], /RT/)
  step(1, { downtown: true })
  assert.equal(drivingPrompt(run, 0, 0, 'pad')[0], 'Hold B / ○')
  assert.equal(drivingPrompt(run, 0, 0, 'touch')[0], 'Hold Boost')
})

test('no boost charge cannot strand a driver and a pause cannot advance capture', () => {
  const { run, step } = play()
  step(200, { downtown: true })
  assert.equal(run.scene, 'hide')
  step(45, { speed: 0, nearest: 4 })
  run.tick(0, { ...frame, wreck: true })
  assert.equal(run.failure, null)
  step(10, { speed: 0, nearest: 4 })
  assert.equal(run.failure, 'boxed')
  step(300, { seen: false })
  assert.equal(run.scene, 'hide')
  const wreck = play()
  wreck.step(1, { wreck: true })
  assert.equal(wreck.run.failure, 'wreck')
})

test('stationary capture warns before BOXED IN and low-speed boost does not trigger high-speed callout', () => {
  const { run, cues, step } = play()
  step(1, { downtown: true })
  // Crawling at 38 mph (~17 m/s) while tapping boost should not trigger Unit 22's boost callout,
  // and the boost callout avoids a hardcoded numeric speed claim.
  step(10, { boosted: true, speed: BOOST_CALL_MS - 5 })
  assert.ok(!cues.includes('boost'))
  step(1, { boosted: true, speed: BOOST_CALL_MS + 2 })
  assert.ok(cues.includes('boost'))
  for (const [, line] of LINES.boost) assert.doesNotMatch(line, /\b(?:one-forty|140)\b/i)
  // Sitting still near a cruiser surfaces a closing-in warning before BOXED IN triggers.
  step(20, { speed: 0, nearest: 6 })
  assert.ok(run.pinned >= 1.9 && run.pinned < PINNED_S)
  assert.equal(run.failure, null)
  const warn = drivingPrompt(run, 4050, 0, 'keyboard')
  assert.equal(warn[0], 'Cops closing in')
  assert.match(warn[1], /Move now/)
  // Driving away clears the warning immediately.
  step(1, { speed: 12, nearest: 6 })
  assert.equal(run.pinned, 0)
  // Stationary car pinned against a wall with cruisers 16 m behind in plain sight must still warn and trigger BOXED IN.
  const pinnedFar = play()
  pinnedFar.step(30, { speed: 0, nearest: 16, seen: true })
  assert.ok(pinnedFar.run.pinned >= 2.9 && pinnedFar.run.failure === null)
  pinnedFar.step(25, { speed: 0, nearest: 16, seen: true })
  assert.equal(pinnedFar.run.failure, 'boxed')
})

// Played with the keys on 2026-12-18 a car went back and forth at the fork for 373 s, 7 m from a cruiser: each shuffle
// over 1.5 m/s cleared the warning, so it was neither caught nor away.
test('a car kept to one spot by the police is caught even while it shuffles, and is warned first', () => {
  const shuffle = (run, step, seconds, frame = {}) => {
    let warnedAt = null
    for (let i = 0; i < seconds * 10 && !run.failure; i++) {
      step(1, { speed: 4, nearest: 7, seen: true, at: [5000 + 6 * Math.sin(i / 8), 6000 + 4 * Math.cos(i / 8)], ...frame })
      if (warnedAt === null && run.pinned >= 1) warnedAt = i / 10
    }
    return warnedAt
  }
  const stuck = play(), warned = shuffle(stuck.run, stuck.step, 60)
  assert.equal(stuck.run.failure, 'boxed')
  assert.ok(warned !== null && warned >= 8, `warned at ${warned} s: time to get out first`)
  // Getting away from the spot answers it.
  const away = play()
  shuffle(away.run, away.step, 14)
  assert.ok(away.run.pinned > 0 && away.run.failure === null)
  away.step(1, { speed: 12, nearest: 7, seen: true, at: [5040, 6000] })
  assert.equal(away.run.pinned, 0)
  // With the cruisers held off or their view blocked it takes longer, and while there is nowhere to hide it still ends: in
  // the city a car stood between two wrecks on the ramp for a minute, with nothing said and no way on.
  for (const frame of [{ nearest: 60 }, { nearest: Infinity, seen: false }]) {
    const kept = play(), told = shuffle(kept.run, kept.step, 60, frame)
    assert.equal(kept.run.failure, 'boxed')
    assert.ok(told >= STALLED_S && told <= STALLED_S + 1.2, `warned at ${told} s: long enough to back out and go round`)
    const out = play()
    shuffle(out.run, out.step, STALLED_S + PINNED_S - 1, frame)
    out.step(1, { speed: 8, at: [5040, 6000], ...frame })
    assert.ok(out.run.failure === null && out.run.pinned === 0, 'driving off in that time answers it')
    // Once hiding is the way out, a spot no cruiser is near or can see is where to be.
    const hiding = play('hide')
    shuffle(hiding.run, hiding.step, 60, frame)
    assert.equal(hiding.run.failure, null)
  }
  // A slow but steady drive is no shuffle.
  const slow = play()
  for (let i = 0; i < 600; i++) slow.step(1, { speed: 4, nearest: 7, seen: true, at: [5000 + i * 0.4, 6000] })
  assert.equal(slow.run.failure, null)
})

test('captions work without sound and a retry or clean escape displaces stale radio', () => {
  const text = []
  const radio = createScanner(() => null, (who, line) => { if (line) text.push([who, line]) })
  radio.cue('opening')
  radio.frame(0)
  assert.equal(text.length, 0)
  for (let i = 0; i < 42; i++) radio.frame(0.1) // the first line waits for the picture
  assert.equal(text.at(-1)[0], 'Dispatch')
  for (let i = 0; i < 300; i++) radio.frame(0.1)
  assert.ok(text.some(([who]) => who === 'Unit 14'))
  assert.ok(text.some(([, line]) => line.includes('Oakland Sector 4')))
  radio.cue('call')
  radio.cue('wreck')
  radio.frame(0.1)
  assert.match(text.at(-1)[1], /four wheels/)
  radio.cue('clear')
  radio.frame(0.1)
  assert.match(text.at(-1)[1], /Bay 2/)
  radio.reset()
})

test('fast driver hears each instruction with its objective, even with sound off', () => {
  const heard = []
  const radio = createScanner(() => null, (name, text) => { if (text) heard.push([run.scene, name + ' ' + text]) })
  const run = new BayRun(radio.cue)
  let hidden = 0, toHide = 0
  for (let tick = 0; tick < 650; tick++) {
    if (run.boosted && run.scene === 'boost') toHide += 0.1
    run.tick(0.1, { ...frame, downtown: true, boosted: tick === 1, seen: false, onAir: radio.onAir })
    radio.frame(0.1)
    if (run.scene === 'hide') hidden++
  }
  const spoken = scene => heard.filter(([when]) => scene === when).map(([, line]) => line).join(' ')
  assert.match(spoken('boost'), /Mack Hey.*Hit the boost/)
  assert.match(spoken('hide'), /Mack Alright.*Duck into an alley.*Dispatch Visual lost.*outbound lanes/)
  // Nobody is cut off, and the objective does not wait for them: in play it once came 12.3 s after the boost, on a straight street.
  assert.match(heard.map(([, line]) => line).join(' '), /Unit 22 Suspect.*Unit 22 Requesting.*Russian Hill.*Mack Alright/)
  assert.ok(toHide <= 8, `the objective to hide came ${toHide.toFixed(1)} s after the boost`)
  assert.match(spoken('garage'), /^Mack Clean.*Bay 2/)
  assert.ok(hidden >= CLEAR_S * 10 && run.scene === 'garage' && !radio.onAir)
  assert.equal(heard.filter(([, line]) => line.includes('Hit the boost')).length, 1)
})

test('a returning sighting cancels Dispatch’s lost call and its queued second half', () => {
  let text = ''
  const radio = createScanner(() => null, (_, line) => { text = line })
  radio.cue('lost')
  radio.frame(0.1)
  assert.match(text, /Visual lost/)
  radio.frame(0.1, true)
  assert.equal(text, '')
  assert.equal(radio.onAir, false)
  radio.frame(6)
  assert.equal(text, '')
})

test('FM reports follow radio and music levels and mute, and the mission’s lines never use the browser’s voice', () => {
  const heard = [], signal = { master: 0.5, sfx: 0.25, music: 0.75, muted: false }
  let clicks = 0, stops = 0, station = 0.4
  const sound = { running: true, context: { currentTime: 0 }, getVolume: () => signal, play: () => clicks++ }
  const device = {
    getVoices: () => [{ localService: false, lang: 'en-US' }, { localService: true, lang: 'en-US' }],
    speak: line => heard.push(line), cancel: () => { stops++ },
  }
  const globals = { document: { hidden: false }, window: { speechSynthesis: device }, SpeechSynthesisUtterance: class {} }
  Object.assign(globalThis, globals)
  try {
    const fm = localSpeech(() => station), scanner = localSpeech()
    fm.say(sound, 'Bay', 'Short cut open.')
    assert.equal(heard[0].voice.localService, true)
    assert.ok(Math.abs(heard[0].volume - 0.5 * 0.75 * 0.4 * 0.84) < 0.001)
    assert.equal(clicks, 0)
    station = 0
    fm.check(sound)
    assert.equal(stops, 1)
    fm.say(sound, 'Bay', 'Off air')
    assert.equal(scanner.say(sound, 'Mack', 'You’re clear.'), false)
    assert.equal(heard.length, 1)
    assert.equal(clicks, 0)
    station = 0.4
    signal.muted = true
    fm.say(sound, 'Bay', 'Muted.')
    scanner.say(sound, 'Mack', 'Muted.')
    assert.equal(heard.length, 1)
  } finally { for (const k of Object.keys(globals)) delete globalThis[k] }
})

test('a bare plate mount is distinct from a white exempt plate and ordinary lettering', () => {
  const stock = { grille: 'honeycomb', blankPlates: false, secondaryParts: 0 }
  for (const on of [false, true]) {
    const word = extra => packLivery(0xffff, { ...stock, ...extra }, on)[1]
    assert.equal(word({}) & (LIVERY_BLANK_PLATES | LIVERY_BARE_MOUNTS), 0)
    assert.equal(word({ blankPlates: true }) & LIVERY_BARE_MOUNTS, 0)
    const mount = word({ bareMounts: true })
    assert.ok(mount & LIVERY_BARE_MOUNTS)
    assert.ok(mount & LIVERY_BLANK_PLATES)
    assert.equal((mount >> LIVERY_GRILLE_SHIFT) & 15, 1)
  }
})
