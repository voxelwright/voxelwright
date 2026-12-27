// The garages' rules (#711, page/garages.ts and page/paint.ts), without a page: a respray as the save keeps it (and
// one that is not), the swatches each a colour the palette has, a finish that does not shine; the bay a building holds
// and its door, wide and tall enough for a car, cut through the front; where a car is in it; the eye inside it; and
// the work, step by step, with every way it can stop (out of the car, the car gone, a car that cannot be made again).
// The page check (test/sf-garage.mjs) drives the K3 through Avenue Body Shop's door in San Francisco.
//
//   node test/garages.mjs
import { FINISHES, SWATCHES, coatOf, colourHex, hexToHsl, hexToPaint, hslToHex, isRespray, nearestColour, normalizeHex, paintName, paintPicker, paintPickerHtml } from '../../../engine/page/paint.ts'
import { carPaintOverrideFor } from '../../../engine/page/car-paint.ts'
import { carColors } from '../../../engine/page/summon.ts'
import { parseSave } from '../../../engine/page/save.ts'
import { BAY_LEAST, GARAGES, DELIVERY_GARAGE, REPAIR_S, SPRAY_S, ARRIVE_S, WAY_OUT, bayEdit, bayEye, beforeDoor, fitBay, garageSites, inBay, isMechanic, mechanicAt, openGarages, outOf, previewHuskPaint, service, standing, toRoom, toWorld, wayIn } from '../places/sf/garages.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, d = 1e-6) => Math.abs(a - b) <= d
/** How far right of the car a point is as an eye sees it (cells; less than 0 is left). */
const rightOf = (eye, car, p) => { const dx = car[0] - eye[0], dz = car[2] - eye[2], l = Math.hypot(dx, dz); return ((p[0] - car[0]) * -dz + (p[2] - car[2]) * dx) / l }
/** Whether the mechanic stands at the car's front corner that the eye sees further right (of that corner and its twin across the car, `front` its way). */
const righter = (eye, car, front, p) => { const a = [car[0] + front[0] * 17, 0, car[2] + front[2] * 17], twin = [2 * a[0] - p[0], 0, 2 * a[2] - p[2]]; return rightOf(eye, car, p) >= rightOf(eye, car, twin) }

console.log('paint')
{
  check(isRespray({ colour: '#b82929', finish: 2 }) && isRespray({ colour: '#b82929', finish: null }) && isRespray({ colour: '', finish: 4 }), 'a colour and a finish, a colour alone, or a finish alone is a respray')
  const bad = [{ colour: '', finish: null }, { colour: 'red', finish: null }, { colour: '#B82929', finish: 2 }, { colour: '#b82929', finish: 7 }, { colour: '#b82929' }, ['#b82929', 2], null, '#b82929']
  check(bad.every((v) => !isRespray(v)), 'nothing else is: no paint at all, a name, upper case, a finish not in the list, a missing finish, an array, null, a string')
  check(FINISHES.length === 6 && FINISHES.every(([id, name]) => typeof id === 'number' && !/factory/i.test(name)) && FINISHES.map(([, n]) => n).join() === 'Gloss,Metallic,Pearl,Satin,Matte,Brushed', 'the 6 real paint finishes (Matte included) have zero Factory option (#1334, #1335, #1359)')
  check(normalizeHex('#FF4F24') === '#ff4f24' && normalizeHex('  ff4f24 ') === '#ff4f24' && normalizeHex('#f42') === '#ff4422' && normalizeHex('abc') === '#aabbcc', 'normalizeHex accepts 6-digit and 3-digit hex with or without #')
  check([null, '', 'red', '#12345', '#gggggg', 'javascript:alert(1)', '#1234567'].every((badHex) => normalizeHex(badHex) === null), 'normalizeHex rejects invalid or unsafe strings')
  check(hslToHex(0, 100, 50) === '#ff0000' && hslToHex(120, 100, 50) === '#00ff00' && hslToHex(240, 100, 50) === '#0000ff' && hslToHex(0, 0, 100) === '#ffffff' && hslToHex(0, 0, 0) === '#000000', 'hslToHex converts primary and extreme HSL values accurately')
  {
    const [h, s, l] = hexToHsl('#ff4f24')
    check(h >= 10 && h <= 14 && s >= 95 && l >= 55 && l <= 59, `hexToHsl decodes Golden Gate Vermilion (${h}, ${s}%, ${l}%)`)
  }
  {
    const html = paintPickerHtml({ name: 'garage', swatches: true })
    check(!/factory/i.test(html) && !html.includes('Custom Colour') && !html.includes('paint-hsl') && html.includes('data-paint-family="rec"') && html.includes('paint-reset'), 'paintPickerHtml is the curated family selector with RESET, no Factory and no freeform picker (#1359)')
  }
  const off = SWATCHES.filter(([, c]) => nearestColour(colourHex(c)) !== c)
  check(off.length === 0, `each swatch is a colour the palette has exactly, so a car in cells comes out as its chip shows (${off.map(([n]) => n).join(', ') || 'all'})`)
  check(new Set(SWATCHES.map(([, c]) => c)).size === SWATCHES.length, 'no two swatches are the same colour')
  check(coatOf({ colour: '#b82929', finish: 2 }).matte && coatOf({ colour: '#b82929', finish: 3 }).matte && coatOf({ colour: '#b82929', finish: 10 }).matte && !coatOf({ colour: '#b82929', finish: 4 }).matte && !coatOf({ colour: '#b82929', finish: null }).matte, 'satin, matte and brushed do not shine; gloss and the car\'s own do')
  check(coatOf({ colour: '', finish: 2 }).colour === null, "a finish alone keeps the car's own colour")
  const red = coatOf({ colour: colourHex(20), finish: 4 }).colour
  check(red === 20, `a red picked from its chip is that red (${red})`)
  const w = hexToPaint('#ffffff'), k = hexToPaint('#000000'), g = hexToPaint('#808080')
  check(w.every((v) => near(v, 1)) && k.every((v) => v === 0) && near(g[0], 0.2158605, 1e-5), 'a hex is linear light, as the podium takes it')
  const pinkBrushed = coatOf({ colour: '#ff69b4', finish: 3 })
  check(pinkBrushed.hex === '#ff69b4' && pinkBrushed.finish === 3 && pinkBrushed.matte === true && pinkBrushed.colour !== null, 'pink brushed preserves exact hex colour and finish id 3 (#930)')
  check(FINISHES.every(([id]) => coatOf({ colour: '', finish: id }).finish === id), 'each OEM paint finish preserves its material id through coatOf (#930)')
}

console.log('the save keeps it')
{
  const at = Date.now()
  const blob = (car) => JSON.stringify({ v: 1, records: { car: { at, value: { car, pose: { x: 1, y: 2, z: 3, yaw: 0 }, left: at, realm: 'sf', release: null } } } })
  const good = parseSave(blob({ from: 'street', model: 'suv', paint: -1, name: 'Richter K3', respray: { colour: '#b82929', finish: 2 } }))
  check(good.kind === 'ok' && good.blob.records.car?.value.car.respray?.colour === '#b82929' && good.bad.length === 0, 'a car with its respray is read back')
  const summon = parseSave(blob({ from: 'summon', model: 'coupe', color: 'Blue', respray: { colour: '', finish: 0 } }))
  check(summon.kind === 'ok' && !!summon.blob.records.car, "the garage's car keeps a respray too")
  const none = parseSave(blob({ from: 'street', model: 'suv', paint: -1, name: 'Richter K3' }))
  check(none.kind === 'ok' && !!none.blob.records.car && none.blob.records.car.value.car.respray === undefined, 'a car never resprayed has none')
  const wrong = parseSave(blob({ from: 'street', model: 'suv', paint: -1, name: 'Richter K3', respray: { colour: 'javascript:', finish: 2 } }))
  check(wrong.kind === 'ok' && !wrong.blob.records.car && wrong.bad.length === 1, 'a record with a respray that is not one is dropped, as a stranger\'s data')
}

// A building as the world has it: solid from x 100 to 120 m and z 190 to 210 m, 10 m tall over ground at 40 m, its
// front on the west (x = 100 m) facing the street.
const land = {
  ground_at: () => 400,
  top_at: () => 7,
  world_kind(x, y, z) { return y <= 400 ? 7 : x >= 1000 && x <= 1200 && z >= 1900 && z <= 2100 && y <= 500 ? 9 : 0 },
}
const SITE = { id: 'test', name: 'Test Body Shop', street: 'Test St', x: 100, z: 200, nx: -1, nz: 0, widthM: 9 }

console.log('the bay')
let bay = null
{
  check(GARAGES.some((g) => g.id === DELIVERY_GARAGE), 'the delivery garage is one of the garages')
  check(GARAGES.every((g) => Math.abs(Math.hypot(g.nx, g.nz) - 1) < 0.01 && g.widthM >= BAY_LEAST.width), 'every garage faces a way and is wide enough for a bay')
  bay = fitBay(SITE, land)
  check(!!bay && bay.fit.widthM >= BAY_LEAST.width && bay.fit.depthM >= BAY_LEAST.depth && bay.fit.heightM >= BAY_LEAST.height, `a building holds a bay a car fits in (${bay && `${bay.fit.widthM} by ${bay.fit.depthM}, ${bay.fit.heightM} m high`})`)
  check(fitBay({ ...SITE, x: 300 }, land) === null, 'where there is no building there is no bay')
  const small = { ...land, world_kind: (x, y, z) => (y <= 400 ? 7 : x >= 1000 && x <= 1040 && z >= 1980 && z <= 2020 && y <= 500 ? 9 : 0) }
  check(fitBay({ ...SITE, widthM: 4 }, small) === null, 'a building too small for a car holds none')
  if (bay) {
    const { fit, door } = bay
    check(door.right - door.left >= 36 && door.high >= 26, `its door is wide and tall enough for a car with room to spare (${(door.right - door.left) / 10} by ${door.high / 10} m; a K3 is 1.9 by 1.7)`)
    // toWorld and toRoom undo each other, and the room's front is at the door, its inside behind it.
    const [x, z] = toWorld(fit, 30, 40), [lx, lz] = toRoom(fit, x, z)
    check(near(lx, 30, 0.6) && near(lz, 40, 0.6) && x > fit.doorX * 10, `a point of the room is in the world behind the door, and back (${lx.toFixed(1)}, ${lz.toFixed(1)})`)
    const edit = bayEdit(bay)
    check(edit.words[0] === 5, `the bay is cut as boxes (${edit.words[1]} of them)`)
    // The door's way through: every cell a car passes through, from the street to the room, is emptied by the last
    // box that covers it.
    const boxes = [], n = edit.words[1]
    for (let i = 0; i < n; i++) boxes.push(Array.from(edit.words.slice(2 + i * 7, 9 + i * 7)))
    const kindAt = (cx, cy, cz) => { let k = null; for (const [x0, x1, y0, y1, z0, z1, kind] of boxes) if (cx >= x0 && cx < x1 && cy >= y0 && cy < y1 && cz >= z0 && cz < z1) k = kind; return k }
    const mid = (door.left + door.right) / 2
    // Mack's entrance on South Van Ness has a hanging sign above the
    // apron. The lit number belongs at the jamb, out of the driver's way.
    const mack = { ...bay, fit: { ...fit, widthM: 6.4, depthM: 9.6, heightM: 3.8 }, door: { left: 11, right: 53, high: 32 } }
    const art = bayEdit(mack, true).words
    const cell = (u, up, d) => {
      const [x, z] = toWorld(mack.fit, u, d), y = fit.floorYCells + up
      for (let i = art.length - 7; i >= 2; i -= 7) {
        if (x >= art[i] && x < art[i+1] && y >= art[i+2] && y < art[i+3] && z >= art[i+4] && z < art[i+5]) return art[i+6] & 15
      }
      return -1
    }
    check(cell(32, 23, 0) === 12 && cell(32, 22, 0) === 0, 'Mack leaves 2.2 m open under a steel shutter')
    check([16, 20, 24].every(y => cell(8, y, -6) === 15) && cell(8, 18, -6) !== 15, 'lit Bay 2 sign faces the approach')
    check(cell(0, 15, 33) === 8 && cell(61, 24, 25) === 15 && cell(59, 6, 25) === 12, 'brick, work lights and tool drawers flank the car')
    let intrusions = 0
    for (let u = 18; u <= 46; u++) for (let d = -12; d < 73; d++) for (let y = 2; y <= 21; y++) {
      if (cell(u, y, d) !== 0) intrusions++
    }
    check(intrusions === 0, 'every cell in the 2.9 m drive into Bay 2 is clear')
    let blocked = 0, inside = 0
    for (let lz2 = -12; lz2 < 60; lz2 += 2) for (let dl = -10; dl <= 10; dl += 2) for (let up = 2; up <= 18; up += 2) {
      const [wx, wz] = toWorld(fit, mid + dl, lz2), k = kindAt(wx, fit.floorYCells + up, wz)
      if (lz2 > 2) inside++
      if (k !== 0) blocked++
    }
    check(blocked === 0 && inside > 0, `a car's way in through the door, 2.1 m wide and 1.8 m high, is open from the pavement to the middle of the room (${blocked} cells in the way)`)
    const floor = toWorld(fit, mid, 30)
    check(kindAt(floor[0], fit.floorYCells, floor[1]) > 0 && (kindAt(floor[0], fit.floorYCells, floor[1]) & 15) === 7, 'it has a concrete floor')
    // In, out, and where the work leaves the car.
    const s = standing(bay)
    check(inBay(bay, [s.x, fit.floorYCells + 6, s.z]) && !outOf(bay, [s.x, fit.floorYCells + 6, s.z]), 'the middle of the room is in the bay')
    const [ox, oz] = toWorld(fit, mid, -20)
    check(!inBay(bay, [ox, fit.floorYCells + 6, oz]) && outOf(bay, [ox, fit.floorYCells + 6, oz]), 'two metres out of the door is out of it')
    const [hx, hz] = toWorld(fit, mid, 20)
    check(!inBay(bay, [hx, fit.floorYCells + 6, hz]), 'a car half through the door is not in yet (all of a K3 is in at 3 m)')
    check(near(Math.sin(s.yaw), fit.nx, 1e-9) && near(-Math.cos(s.yaw), fit.nz, 1e-9), 'the car is left facing out of the door')
    // The eye: inside the room, a person's height up, looking at the car.
    const eye = bayEye(bay, [s.x, fit.floorYCells + 8, s.z], [fit.nx, 0, fit.nz])
    const back = bayEye(bay, [s.x, fit.floorYCells + 8, s.z], [-fit.nx, 0, -fit.nz])
    check(toRoom(fit, eye.at[0], eye.at[2])[1] < 20 && toRoom(fit, back.at[0], back.at[2])[1] > fit.depthM * 10 - 20, "the eye is at the end the car's nose points to: the door when it faces out, the back as it comes in")
    const [elx, elz] = toRoom(fit, eye.at[0], eye.at[2])
    const look = [Math.sin(eye.yaw), -Math.cos(eye.yaw)], to = [s.x - eye.at[0], s.z - eye.at[2]], tl = Math.hypot(to[0], to[1])
    check(elx > 2 && elx < fit.widthM * 10 - 2 && elz > 2 && elz < fit.depthM * 10 && eye.at[1] > fit.floorYCells + 12, `the eye that watches the work is inside the room, above head height (${elx.toFixed(0)}, ${elz.toFixed(0)}, ${eye.at[1] - fit.floorYCells} up)`)
    check((look[0] * to[0] + look[1] * to[1]) / tl > 0.999, 'and looks at the car')
    // On a phone held upright: behind the car on its line, as far back as the bay lets it be, looking at it.
    const car = [s.x, fit.floorYCells + 8, s.z], tall = bayEye(bay, car, [-fit.nx, 0, -fit.nz], true), tallOut = bayEye(bay, car, [fit.nx, 0, fit.nz], true)
    const [tlx, tlz] = toRoom(fit, tall.at[0], tall.at[2]), [clx] = toRoom(fit, car[0], car[2]), [, olz] = toRoom(fit, tallOut.at[0], tallOut.at[2])
    const tlook = [Math.sin(tall.yaw), -Math.cos(tall.yaw)], tto = [car[0] - tall.at[0], car[2] - tall.at[2]], ttl = Math.hypot(tto[0], tto[1])
    check(Math.abs(tlx - clx) < 4 && tlz < -15 && tall.at[1] < fit.floorYCells + bay.door.high && (tlook[0] * tto[0] + tlook[1] * tto[1]) / ttl > 0.999, `upright, as it comes in the eye is behind it on its line, out past the door and under its top, looking at it (${tlx.toFixed(0)} by ${clx.toFixed(0)}, ${tlz} out, ${tall.at[1] - fit.floorYCells} up)`)
    check(olz > fit.depthM * 10 - 6, 'and once it faces out, under the ceiling at the back')
    // The mechanic: on the floor in the room, by the front corner on the side away from the eye, facing the car.
    const mech = mechanicAt(bay, car, [-fit.nx, 0, -fit.nz], back.at), [mlx, mlz] = toRoom(fit, mech.at[0], mech.at[2]), [elx2] = toRoom(fit, back.at[0], back.at[2])
    const mlook = [Math.sin(mech.yaw), -Math.cos(mech.yaw)], mto = [car[0] - mech.at[0], car[2] - mech.at[2]], mtl = Math.hypot(mto[0], mto[1])
    const mt = mechanicAt(bay, car, [-fit.nx, 0, -fit.nz], tall.at, true), [mtx, mtz] = toRoom(fit, mt.at[0], mt.at[2]), clz = toRoom(fit, car[0], car[2])[1]
    check(Math.abs(mtx - clx) > 12 && Math.abs(mtx - fit.widthM * 5) <= Math.abs(clx - fit.widthM * 5) + 20 && mtx >= 5 && mtx <= fit.widthM * 10 - 5, `seen from behind (upright), the mechanic stands beside the car where the room is wider (${mtx.toFixed(0)} by ${clx.toFixed(0)})`)
    check(mtz < clz && mtz > tlz, `seen from behind, they stand beside its rear door, between the eye and the car's middle (${mtz.toFixed(0)}; the car's middle ${clz.toFixed(0)}, the eye ${tlz.toFixed(0)})`)
    const nearEye = bayEye(bay, [toWorld(fit, clx, 30)[0], car[1], toWorld(fit, clx, 30)[1]], [-fit.nx, 0, -fit.nz], true), deep = bayEye(bay, [toWorld(fit, clx, 70)[0], car[1], toWorld(fit, clx, 70)[1]], [-fit.nx, 0, -fit.nz], true)
    const [, nlz] = toRoom(fit, nearEye.at[0], nearEye.at[2]), [, dlz] = toRoom(fit, deep.at[0], deep.at[2])
    check(nlz === -50 && dlz === -36, `upright, the eye keeps 8 m back from the car's middle wherever it stops, at most 6.4 m out and at least 3.6 (${nlz}, ${dlz})`)
    check(mech.at[1] === fit.floorYCells && mlx >= 5 && mlx <= fit.widthM * 10 - 5 && mlz > toRoom(fit, car[0], car[2])[1] && righter(back.at, car, [-fit.nx, 0, -fit.nz], mech.at) && (mlook[0] * mto[0] + mlook[1] * mto[1]) / mtl > 0.8, `the mechanic stands on the floor by the car's front corner the eye sees further right (towards the card), facing it (${mlx.toFixed(0)}, ${mlz.toFixed(0)})`)
    // A car stopped off the middle, or by a wall (seen at Avenue Body Shop and Fix Auto Folsom, #733: the mechanic
    // squeezed against the wall at the picture's edge): to its right as the eye sees it where there is room, and with room.
    for (const lx of [16, 30, fit.widthM * 10 - 30, fit.widthM * 10 - 16]) {
      const [wx, wz] = toWorld(fit, lx, 50), off = [wx, fit.floorYCells + 8, wz], e2 = bayEye(bay, off, [-fit.nx, 0, -fit.nz]), m2 = mechanicAt(bay, off, [-fit.nx, 0, -fit.nz], e2.at), [m2x] = toRoom(fit, m2.at[0], m2.at[2])
      const room = lx > 20 && lx < fit.widthM * 10 - 20
      check(Math.abs(m2x - lx) >= 15 && m2x >= 5 && m2x <= fit.widthM * 10 - 5 && (!room || righter(e2.at, off, [-fit.nx, 0, -fit.nz], m2.at)), `a car stopped ${(lx / 10).toFixed(1)} m from the room's left: the mechanic stands clear of it${room ? ', at the corner seen further right' : ', on the side with room'} (${m2x.toFixed(0)})`)
    }
  }
}
{
  // The pavement before the door is kept clear of a shop's planter (seen at Avenue Body Shop, where one stood by the door).
  const g = GARAGES.find((s) => s.id === DELIVERY_GARAGE), open = openGarages()
  const at = (out, along) => [g.x + g.nx * out - g.nz * along, g.z + g.nz * out + g.nx * along]
  check(open.length === GARAGES.length && open.includes(DELIVERY_GARAGE), `the delivery opens every garage in the city, its own among them (${open.length})`)
  check(beforeDoor(open, ...at(1, -1.1)) && beforeDoor(open, ...at(4, 2)), 'the pavement before the door is kept clear (where the planter stood, and out to the kerb)')
  check(!beforeDoor(open, ...at(8, 0)) && !beforeDoor(open, ...at(1, g.widthM)) && !beforeDoor(open, ...at(-3, 0)) && !beforeDoor([], ...at(1, 0)), 'but not across the street, along the block, inside the building, or with no garage open')
}

console.log('the garages of the city')
{
  const shop = (n, c = 'boutique') => ({ n, c })
  const yes = ['Avenue Body Shop', "Pierre's Auto Body", 'Big O Tires', 'Smog Queen', 'Luscious Garage', 'Fix Auto Folsom', 'Pacific Collision Care', 'Sung\'s Automotive', 'Noe Valley Auto Works', "Sal’s Autohaus", 'Auto City Repair']
  const no = ["O'Reilly Auto Parts", 'Glass Plus Auto Glass', 'The Garage', 'The Body Shop - Embarcadero', 'Garage Door Experts', 'SFC Auto Sales', 'Garage Sale', 'Market Garage', 'Shoe Repair', 'iPhone Repair', 'Watch Repair & Battery', 'All Auto Dismantlers']
  const wrong = yes.filter((n) => !isMechanic(shop(n))), stray = no.filter((n) => isMechanic(shop(n)))
  check(!wrong.length && !stray.length, `a repair or body shop is a garage by its name (${wrong.join(', ') || 'all'}), and parts, glass, sales, a cosmetics shop, a door fitter, shoe, phone and watch repair are not (${stray.join(', ') || 'none'})`)
  check(!isMechanic(shop("Bad Joe's Body Shop", 'fitness')) && !isMechanic(shop('Garage Cafe', 'coffee')) && !isMechanic(shop('Mechanics Bank', 'bank')) && !isMechanic(shop('The Garage', 'fitness')), 'nor is a gym, a cafe or a bank with a mechanic\'s word in its name')
  check(isMechanic({ n: 'Stan Carlsen', fn: 'Stan Carlsen Body Shop', c: 'boutique' }), 'a sign cut short is read by its full name')
  const one = { n: 'Mo Auto Body', c: 'boutique', a: '12 Main Street', x: 10, z: 10, nx: 1, nz: 0, w: 9 }
  const listed = garageSites([one, { ...one, x: 12 }, { ...one, n: 'Other Auto Body', x: 11 }, { ...one, x: 900 }, { ...one, x: 400, a: '7;9 Elm St #4' }, { ...one, n: 'Mo Auto Parts', x: 500 }])
  check(listed.length === 3, `a shop mapped twice at one door is one garage, as is a second at the same door; one of the same name across town is another (${listed.length})`)
  check(listed.map((g) => g.id).join() === 'mo-auto-body,mo-auto-body-3,mo-auto-body-2' && listed[0].street === 'Main Street' && listed[2].street === 'Elm St', `each named, a second of a name numbered from the west, its street without its number (${listed.map((g) => `${g.id} ${g.street}`).join(', ')})`)
  check(GARAGES.length >= 60 && GARAGES.every((g) => isMechanic({ n: g.name, c: 'boutique' })), `the garages opened are the city's repair and body shops (${GARAGES.length}), each found by test/sf-garage-doors.mjs`)
}
{
  // The world with a bay cut: the land's cells, under the edit's (the last box over a cell sets it).
  const cut = (world, edit) => {
    const w = edit.words, at = new Map()
    const put = (x0, x1, y, z, kind) => { const key = y * 1e6 + z, row = at.get(key) ?? []; row.push([x0, x1, kind]); at.set(key, row) }
    for (let i = 0; i < w[1]; i++) { const [x0, x1, y0, y1, z0, z1, kind] = w.slice(2 + i * 7, 9 + i * 7); for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) put(x0, x1, y, z, kind) }
    return (x, y, z) => { let k = null; for (const [x0, x1, kind] of at.get(y * 1e6 + z) ?? []) if (x >= x0 && x < x1) k = kind; return (k ?? world(x, y, z)) !== 0 }
  }

  // A narrow front beside a pavement post.
  const site = { ...SITE, widthM: 5.6 }
  const beside = (offset) => ({
    ...land,
    world_kind(x, y, z) {
      return x === 967 && z === 2000 - offset && y <= 430 ? 9 : land.world_kind(x, y, z)
    },
  })
  for (const side of [-1, 1]) {
    const street = beside(side * 3)
    const bay = fitBay(site, street)
    check(bay?.lane === 32 - side * 10 && bay.door.right - bay.door.left === 38,
      'a 3.8 m door leaves the post beside the driveway')
    if (bay) {
      const solid = cut(street.world_kind, bayEdit(bay))
      check(wayIn(bay, solid) === null && wayIn({ ...bay, lane: 32 }, solid, -14)?.why === 'blocked',
        'the whole car can drive through the shifted door where a centred approach hits the post')
      check(solid(967, 415, 2000 - side * 3), 'cutting the door leaves the post in place')
      check(bay.door.left >= 3 && bay.door.right <= 61, 'each side keeps 30 cm for its jamb and wall')
    }
  }
  check(!fitBay(site, beside(0)), 'no door when both approaches are blocked')
  const wider = fitBay(site, beside(8))
  check(wider?.lane === 27 && wider.door.right - wider.door.left === 42, 'a full-width door still takes priority')

  // Ground (concrete to 40 m) and a building 20 m deep and 20 wide behind a front at (px, pz) metres facing (nx, nz).
  const city = (px, pz, nx, nz, extra = () => 0) => (x, y, z) => {
    const e = extra(x, y, z)
    if (e) return e
    const dx = x / 10 - px, dz = z / 10 - pz, out = dx * nx + dz * nz, along = dz * nx - dx * nz
    if (y <= 400) return 7
    return out <= 0 && out >= -20 && Math.abs(along) <= 10 && y <= 500 ? 9 : 0
  }
  const landOf = (world) => ({ ground_at: () => 400, top_at: () => 7, world_kind: world })
  const r = Math.SQRT1_2, angled = { ...SITE, nx: -r, nz: -r }, world = city(angled.x, angled.z, -r, -r)
  const bay = fitBay(angled, landOf(world))
  check(!!bay && Math.abs(bay.fit.nx + r) < 1e-9, `a shop whose front is at an angle to the grid (Mission Street, SoMa) holds a bay square to its front (${bay && `${bay.fit.widthM} by ${bay.fit.depthM} m`})`)
  if (bay) {
    const edit = bayEdit(bay), solid = cut(world, edit)
    check(edit.words[0] === 5, `the angled bay is cut as boxes (${edit.words[1]} of them)`)
    const way = wayIn(bay, solid)
    check(way === null, `its way in is drivable, from ${WAY_OUT / 10} m out in the street to the stop line (${way && `${way.why} at ${toRoom(bay.fit, way.at[0], way.at[2]).map(Math.round)}`})`)
    const [fx, fz] = toWorld(bay.fit, bay.lane, 40), [bx, bz] = toWorld(bay.fit, bay.lane, Math.round(bay.fit.depthM * 10) + 6)
    check(solid(fx, bay.fit.floorYCells, fz) && !solid(fx, bay.fit.floorYCells + 10, fz) && world(bx, bay.fit.floorYCells + 10, bz) !== 0 && solid(bx, bay.fit.floorYCells + 10, bz), 'it has a floor, room over it, and the building is left standing behind it')
    // A block in the door, as high as a bumper: seen.
    const [dx, dz] = toWorld(bay.fit, bay.lane, 0), y0 = bay.fit.floorYCells
    const blocked = (x, y, z) => (Math.abs(x - dx) <= 2 && Math.abs(z - dz) <= 2 && y > y0 && y <= y0 + 7) || solid(x, y, z)
    check(wayIn(bay, blocked) !== null, 'a block in its door is found')
    const sunk = (x, y, z) => (Math.abs(x - dx) <= 30 && Math.abs(z - dz) <= 30 && y <= y0 && toRoom(bay.fit, x, z)[1] < -20 ? false : solid(x, y, z))
    check(wayIn(bay, sunk)?.why === 'hole', 'as is a hole before it')
  }
  // A tree on the pavement before the middle of the front: the door is beside it, where a shop's driveway is.
  const sq = { ...SITE, widthM: 14 }, plain = city(sq.x, sq.z, -1, 0)
  const tree = (x, y, z) => (Math.abs(x - 970) <= 2 && Math.abs(z - 2000) <= 2 && y > 400 && y < 460 ? 10 : 0)
  const open = fitBay(sq, landOf(plain)), shifted = fitBay(sq, landOf(city(sq.x, sq.z, -1, 0, tree)))
  check(!!open && !!shifted && shifted.lane !== open.lane && wayIn(shifted, cut(city(sq.x, sq.z, -1, 0, tree), bayEdit(shifted))) === null, `a tree before the middle of the front moves the door beside it (${open?.lane} to ${shifted?.lane} cells across), and the way in is clear`)
  const row = (x, y, z) => (Math.abs(x - 970) <= 2 && z % 30 < 4 && y > 400 && y < 460 ? 10 : 0)
  check(fitBay(sq, landOf(city(sq.x, sq.z, -1, 0, row))) === null, 'trees all along the front leave no way in, and no bay')
}

console.log('the work')
if (bay) {
  const s = standing(bay)
  /** A page for the work: a car the player drives, moved by the check. */
  const page = () => {
    const log = [], cars = [{ id: 1, at: [s.x - 400, bay.fit.floorYCells + 6, s.z], front: [bay.fit.nx * -1, 0, 0], speed: 2 }]
    let riding = cars[0], held = false, paint = null, made = 1, refuse = false, repaired = 0
    const n = {
      riding: () => riding,
      where: (car) => (car.gone ? null : car),
      bays: () => [bay],
      hold: (on) => { held = on; log.push(`hold ${on}`) },
      repair: () => { repaired++; log.push('repair') },
      remake: async (car, b, p, out) => {
        log.push(`remake ${p ? p.colour : 'own'}${out ? ' out' : ''}`)
        await null
        if (refuse) return null
        const next = { id: ++made, at: [s.x, b.fit.floorYCells + 6, s.z], front: [b.fit.nx, 0, b.fit.nz], speed: 0 }
        car.gone = true
        riding = next
        paint = p
        return next
      },
      paint: () => paint,
      step: (phase, _b, through) => { if (through === 0) log.push(phase) },
      done: (car, _b, p) => log.push(`done ${car.id} ${p ? p.colour : 'own'}`),
    }
    return { n, log, get riding() { return riding }, set riding(r) { riding = r }, get held() { return held }, get repaired() { return repaired }, set refuse(v) { refuse = v }, car: cars[0] }
  }
  const run = async (w, secs, dt = 0.05) => { for (let t = 0; t < secs; t += dt) { w.tick(dt); await null } }

  {
    const p = page()
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    const other = { ...bay, site: { ...bay.site, id: 'other' } }
    const target = { ...bay, site: { ...bay.site, id: DELIVERY_GARAGE } }
    let open = other
    const w = service({ ...p.n, deliveryCar: () => p.car, bays: () => [open] })
    await run(w, ARRIVE_S + REPAIR_S + 1)
    check(w.phase === 'idle' && !p.held && p.repaired === 0, 'another garage cannot service or remake the delivery car')
    open = target
    p.riding = { ...p.car }
    await run(w, 0.2)
    check(w.phase === 'idle', 'a different car cannot start the targeted service')
    p.riding = p.car
    await run(w, 0.1)
    check(w.phase === 'arriving' && p.held, 'the original car is admitted at the designated door')
  }
  {
    const p = page(), target = { ...bay, site: { ...bay.site, id: DELIVERY_GARAGE } }
    let expected = p.car, receipts = 0, body = p.car
    const w = service({ ...p.n, where: (car, source) => (source === 'solver' && car === p.car ? body : car), deliveryCar: () => expected, bays: () => [target], received() { expected = null; receipts++ } })
    w.tick(0.1)
    check(!receipts, 'Mack waits for a physical entry into Bay 2')
    // At speed outside the wall: the picture runs ahead of the body, through it and into the bay.
    const inside = [s.x, bay.fit.floorYCells + 6, s.z]
    body = { ...p.car, speed: 30 }
    p.car.at = inside
    w.tick(0.1)
    check(!receipts, 'nor is a car drawn in the bay in it while its body is still outside')
    body.at = inside
    p.car.speed = body.speed = 6.5 // As a driver still on the gas did, into the tool chests.
    w.tick(0.1)
    check(receipts === 1 && w.phase === 'idle' && !p.held && !p.repaired, 'Mack receives the Toro before a repair can start')
    p.riding = { ...p.car, id: 2, speed: 0 }
    w.tick(0.1)
    check(receipts === 1 && w.phase === 'arriving' && p.held, 'once released, the same shop services a different car normally')
  }
  {
    const p = page(), w = service(p.n)
    await run(w, 0.5)
    check(w.phase === 'idle', 'nothing happens while the car is out in the street')
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    p.car.speed = 6
    await run(w, 0.2)
    check(w.phase === 'idle', 'nor while it is driven through the bay fast (over 3 m/s)')
    p.car.speed = 1
    await run(w, 0.1)
    check(w.phase === 'arriving' && p.held && w.bay === bay, 'brought in slowly, it is held and the work begins')
    await run(w, ARRIVE_S + REPAIR_S / 2 + 0.1)
    check(w.phase === 'repair' && p.repaired === 1, 'a mechanic mends it halfway through the repair')
    await run(w, REPAIR_S)
    check(w.phase === 'paint' && p.repaired === 1, 'then the respray is up, mended once')
    w.pick({ colour: '#b82929', finish: 2 })
    w.spray()
    check(w.phase === 'spraying', 'spraying begins')
    await run(w, SPRAY_S + 0.2)
    check(w.phase === 'paint' && p.log.includes('remake #b82929') && p.riding.id === 2, 'the paint goes on: the car is made again in it where it stands (not turned round), and the respray is up again to look')
    w.pick({ colour: '', finish: 4 })
    w.spray()
    await run(w, SPRAY_S + 0.2)
    check(p.log.filter((l) => l.startsWith('remake')).length === 2 && p.riding.id === 3, 'it can be sprayed again')
    w.finish()
    await run(w, 0.1)
    check(w.phase === 'leaving' && !p.held && p.log.includes('remake  out') && p.log.includes('done 4 '), `driving out makes it again facing the door, in the paint it wears, and lets it go (${p.log.slice(-3).join()})`)
    p.riding.at = [s.x - 300, bay.fit.floorYCells + 6, s.z]
    await run(w, 0.1)
    check(w.phase === 'idle', 'out of the door, the work is over')
    // (The two 'repair's are the step beginning and the mending halfway through it.)
    check(p.log.join() === 'hold true,arriving,repair,repair,paint,spraying,remake #b82929,paint,spraying,remake ,paint,finishing,remake  out,hold false,done 4 ,leaving,idle', `in that order (${p.log.join()})`)
  }
  {
    const p = page()
    const previews = []
    const w = service({ ...p.n, preview: (_car, paint) => previews.push(paint) })
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + REPAIR_S + 0.3)
    w.pick({ colour: '#ff4f24', finish: 0 })
    w.pick({ colour: '#22aaee', finish: 4 })
    check(previews.length === 2 && previews[0]?.colour === '#ff4f24' && previews[1]?.colour === '#22aaee' && previews[1]?.finish === 4, 'picking swatches or custom colour live-previews on the car in the bay immediately')
    w.finish()
    await run(w, 0.1)
    check(previews.length === 3 && previews[2] === null, 'driving out without spraying rolls back unsprayed live preview to the committed coat')
  }
  {
    const p = page()
    const previews = []
    const w = service({ ...p.n, remake: async () => null, preview: (_car, paint) => previews.push(paint) })
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + REPAIR_S + 0.3)
    w.pick({ colour: '#ff4f24', finish: 0 })
    w.spray()
    await run(w, SPRAY_S + 0.2)
    check(w.phase !== 'spraying' && previews.length === 2 && previews[1] === null, 'a spray that fails takes the unsprayed preview off the car')
  }
  {
    const p = page(), w = service(p.n)
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + REPAIR_S + 0.3)
    w.finish()
    await run(w, 0.1)
    check(w.phase === 'leaving' && p.log.includes('remake own out') && p.log.includes('done 2 own'), "driving out without a spray turns the car round to face out, in its own paint")
  }
  {
    const p = page(), w = service(p.n)
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + 0.3)
    p.riding = null
    await run(w, 0.1)
    check(w.phase === 'leaving' && !p.held, 'getting out mid-repair stops the work and lets the car go')
    p.car.gone = true
    await run(w, 0.1)
    check(w.phase === 'idle', 'and once the car is gone it is over')
  }
  {
    const p = page(), w = service(p.n)
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + REPAIR_S + 0.3)
    p.refuse = true
    w.pick({ colour: '#b82929', finish: null })
    w.spray()
    await run(w, SPRAY_S + 0.2)
    check(w.phase === 'leaving' && !p.held && p.riding === p.car, 'a car that cannot be made again in its new paint ends the work as it is, never left held')
  }
  {
    const p = page(), w = service(p.n)
    p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
    await run(w, ARRIVE_S + 0.3)
    w.cancel()
    check(w.phase === 'leaving' && !p.held, 'a reset stops the work and lets the car go')
    w.spray(); w.finish(); w.pick({ colour: '#000000', finish: null })
    check(w.phase === 'leaving' && w.picked === null, 'nothing on the card works once it is over')
  }
  {
    // Recovery or teleport moving the car clear of the bay (even sideways, vertically, or behind the rear wall) stops service cleanly (#2061).
    for (const [label, offset] of [['behind the back wall', [0, 0, 500]], ['sideways clear of the shop', [400, 0, 0]], ['above the roof', [0, 500, 0]], ['out the front door', [-300, 0, 0]]]) {
      const p = page(), w = service(p.n)
      p.car.at = [s.x, bay.fit.floorYCells + 6, s.z]
      await run(w, ARRIVE_S + REPAIR_S + 0.3)
      check(w.phase === 'paint' && p.held, `in paint before relocation (${label})`)
      p.car.at = [s.x + offset[0], bay.fit.floorYCells + 6 + offset[1], s.z + offset[2]]
      await run(w, 0.05)
      check(w.phase === 'leaving' && !p.held, `relocating the car ${label} stops bay service and releases hold (phase=${w.phase}, held=${p.held})`)
      await run(w, 0.05)
      check(w.phase === 'idle', `and returns the garage to idle once clear of the room (${label}, phase=${w.phase})`)
    }
  }
}

{
  // The "parked nearby" notice names a resprayed car by the colour it wears (#752: a Teal coupe was called red).
  const named = SWATCHES.every(([name, c]) => paintName({ colour: colourHex(c), finish: 1 }) === name)
  check(named && paintName(null) === null && paintName({ colour: '', finish: null }) === null, 'a respray is named by its swatch (Teal, Signal red, …); none, or the factory colour, by none')
}
{
  // Live HSK1 garage preview updates t.husk.paint for custom colour, finish-only, stock reset, and unsprayed rollback (#2061).
  const teal = previewHuskPaint(undefined, 'suv', { colour: '#1f7f7a', finish: 1 })
  const [tr, tg, tb] = hexToPaint('#1f7f7a')
  check(!!teal && near(teal.color[0], tr) && near(teal.color[1], tg) && near(teal.color[2], tb) && teal.finish?.pearl === true, 'HSK1 custom colour + pearl finish live-previews on a factory car')
  const finishOnly = previewHuskPaint(undefined, 'suv', { colour: '', finish: 2 })
  check(!!finishOnly && finishOnly.color[0] > 0.25 && finishOnly.color[0] < 0.4 && finishOnly.finish?.roughness === 0.48, 'HSK1 finish-only preview preserves the model factory colour so satin/matte shows live')
  check(previewHuskPaint(undefined, 'suv', null) === undefined, 'rolling back an unresprayed factory car restores stock undefined paint')
  const variant = { color: [0.12, 0.24, 0.65], refLuminance: 0.22 }
  const varFinish = previewHuskPaint(variant, 'saloon', { colour: '', finish: 10 }, false)
  check(!!varFinish && varFinish.color === variant.color && varFinish.refLuminance === 0.22 && varFinish.finish?.roughness === 0.82, 'HSK1 finish-only preview preserves a street paint variant colour and refLuminance')
  check(previewHuskPaint(variant, 'saloon', null, false) === variant, 'rolling back an unresprayed street variant restores its variant paint')
  check(previewHuskPaint(teal, 'suv', null, true) === undefined, 'picking Stock on an already-resprayed car clears back to factory paint live')
  const rolledBack = previewHuskPaint(teal, 'suv', { colour: '#1f7f7a', finish: 1 }, true)
  check(!!rolledBack && near(rolledBack.color[0], tr) && rolledBack.finish?.pearl === true, 'driving out without spraying restores the prior committed respray coat')
  // Coated street cars (like the intro black K3) and Valet-coloured summons must match the colour Spray commits for Stock and finish-only (#2061).
  const blackCoat = 12 | (1 << 8)
  const expectedBlack = carPaintOverrideFor({ body: { palette: [blackCoat], roles: ['paint'] } }, -1).color
  const coatedStock = previewHuskPaint(teal, 'suv', null, true, blackCoat)
  check(!!coatedStock && near(coatedStock.color[0], expectedBlack[0]) && near(coatedStock.color[1], expectedBlack[1]) && near(coatedStock.color[2], expectedBlack[2]) && !coatedStock.finish, 'picking Stock on a resprayed coated car previews its street coat colour, not silver factory')
  const coatedSatin = previewHuskPaint(teal, 'suv', { colour: '', finish: 2 }, true, blackCoat)
  check(!!coatedSatin && near(coatedSatin.color[0], expectedBlack[0]) && coatedSatin.finish?.roughness === 0.48, 'finish-only preview on a resprayed coated car keeps its street coat colour')
  const greenCoat = 12 | (carColors.Green << 8)
  const expectedGreen = carPaintOverrideFor({ body: { palette: [greenCoat], roles: ['paint'] } }, -1).color
  const valetStock = previewHuskPaint(teal, 'coupe', null, true, greenCoat)
  check(!!valetStock && near(valetStock.color[0], expectedGreen[0]) && near(valetStock.color[1], expectedGreen[1]) && near(valetStock.color[2], expectedGreen[2]), 'picking Stock on a resprayed green Valet coupe previews green, not factory red')
  const valetSatin = previewHuskPaint(teal, 'coupe', { colour: '', finish: 2 }, true, greenCoat)
  check(!!valetSatin && near(valetSatin.color[1], expectedGreen[1]) && valetSatin.finish?.roughness === 0.48, 'finish-only preview on a resprayed green Valet coupe keeps green')
}
{
  // The mechanic is hidden for now (owner, 2026-12-05): the garage works with no one in the bay.
  const { MECHANIC_SHOWN } = await import('../places/sf/features/garages.ts')
  check(MECHANIC_SHOWN === false, 'the mechanic is hidden')
}

console.log('a building with rooms of its own where a bay goes (#2580)')
{
  const { garagesFeature: feat } = await import('../places/sf/features/garages.ts')
  const FREE = 0, TAKEN = 1, UNKNOWN = 2
  const mack = GARAGES.find((g) => g.id === DELIVERY_GARAGE), off = (g) => Math.hypot(g.x - mack.x, g.z - mack.z)
  // The nearest other garage is further off than the delivery's, so a bay that cannot be laid is first in the queue.
  const next = GARAGES.filter((g) => off(g) > 60 && off(g) < 300).sort((a, b) => off(a) - off(b))[0], sites = [mack, next]
  const under = (g, x, z) => { const dx = x / 10 - g.x, dz = z / 10 - g.z, out = dx * g.nx + dz * g.nz; return out <= 0 && out >= -16 && Math.abs(dz * g.nx - dx * g.nz) <= 12 }
  const node = () => ({ style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, addEventListener() {}, removeEventListener() {}, querySelector: node, querySelectorAll: () => [] })
  const settle = () => new Promise((r) => setTimeout(r, 0))
  /** A page with the two garages. `says` is what the core answers for each one's ground; `answers` false is a core without the question. */
  const page = async (says = {}, { answers = true, built = true } = {}) => {
    const p = { says, laid: [], live: new Set(), eye: mack, seconds: 0, unrouted: 0, told: [], ready: true }
    const land = {
      ground_at: () => 400, top_at: () => 7, feet_at: (x, z) => (built && sites.some((g) => under(g, x, z)) ? 491 : 401),
      world_kind: (x, y, z) => (y <= 400 ? 7 : built && y <= 490 && sites.some((g) => under(g, x, z)) ? 9 : 0),
      ...(answers ? { bay_rooms_at: (x, z) => p.says[sites.find((g) => Math.hypot(x / 10 - g.x, z / 10 - g.z) < 30)?.id] ?? FREE } : {}),
    }
    feat.init({
      land, open: sites.map((g) => g.id), places: async () => ({ shops: [], categories: [], neighborhoods: [] }), ready: () => p.ready,
      lay: (edit) => { p.laid.push(sites.find((g) => Math.hypot((edit.box[0] + edit.box[3]) / 20 - g.x, (edit.box[2] + edit.box[5]) / 20 - g.z) < 30).id); p.live.add(p.laid.length); return p.laid.length },
      retained: (n) => p.live.has(n), riding: () => null, where: () => null, speed: () => 0, hold() {}, repair() {}, remake: async () => null, paint: () => null, done() {}, shot() {},
      eye: () => ({ at: [p.eye.x * 10, 420, p.eye.z * 10], yaw: 0, pitch: 0 }), tall: () => false, setEye() {}, fov: () => 60, setFov() {}, sound() {}, sparks() {}, mist() {}, jet() {},
      ensureMap: async () => true, route: () => true, unroute: () => { p.unrouted++ }, openMap() {}, notice: (text) => { p.told.push(text) },
    })
    p.tick = async (n = 6) => { for (let i = 0; i < n; i++) { p.seconds += 0.3; feat.onTick(0.3, { seconds: p.seconds }); await settle() } }
    p.pins = () => feat.markers().map((m) => m.name)
    p.bays = () => feat.bays.map((b) => b.site.id).sort()
    /** The world lets its cells go, and the core answers this from now on. */
    p.again = async (now) => { p.live.clear(); p.laid.length = 0; Object.assign(p.says, now); p.seconds += 1; await p.tick() }
    await p.tick()
    return p
  }
  const both = [mack.id, next.id].sort().join(), names = [mack.name, next.name].join(), had = globalThis.document, warn = console.warn
  globalThis.document = { head: node(), body: node(), documentElement: node(), getElementById: () => null, createElement: node, addEventListener() {}, removeEventListener() {} }
  try {
    let p = await page()
    check(p.bays().join() === both && p.laid.length === 2, 'both garages open where nothing is in the way')
    feat.deliver(); await p.tick(12)
    await p.again({ [mack.id]: UNKNOWN })
    check(p.laid.join() === next.id && p.bays().join() === next.id, `while its tile is away a bay is not laid, and does not hold up the next one (laid ${p.laid.join() || 'none'})`)
    check(p.pins().join() === names && feat.delivery === 'going' && !p.unrouted, 'it keeps its pin and the delivery to it')
    p.says[mack.id] = FREE; await p.tick()
    check(p.bays().join() === both && p.laid.join() === [next.id, mack.id].join(), 'and is laid once the tile is in')
    // The same through a world reset.
    p.says[mack.id] = UNKNOWN; p.laid.length = 0; p.live.clear(); feat.reset(); await p.tick()
    const waited = !p.laid.includes(mack.id)
    p.says[mack.id] = FREE; await p.tick()
    check(waited && p.bays().join() === both, 'a world reset is the same')

    await p.again({ [mack.id]: TAKEN })
    check(!p.laid.includes(mack.id) && p.bays().join() === next.id && p.pins().join() === next.name, 'a building that took its place closes the garage: no cells, no bay, no pin')
    check(feat.delivery === 'none' && p.unrouted === 1 && p.told.join() === `${mack.name} is closed.`, `the delivery to it ends, with its route, and is told once (${p.told.join()})`)
    feat.deliver(); await p.tick()
    check(feat.delivery === 'none' && p.told.length === 2, 'and one asked for later ends as well')
    p.ready = false; p.says[mack.id] = UNKNOWN; await p.tick()
    const kept = p.pins().join() === next.name
    p.ready = true; await p.tick()
    check(kept && p.pins().join() === next.name && !p.laid.includes(mack.id), 'its tile going away does not bring the pin back')
    p.eye = { x: mack.x + 5000, z: mack.z }; await p.tick()
    p.says[mack.id] = FREE; await p.tick()
    check(p.pins().join() === names, 'with the building gone the pin is back, from across town')
    p.eye = mack; await p.tick()
    check(p.bays().join() === both, 'and the garage opens again')
    feat.destroy()

    p = await page({ [mack.id]: UNKNOWN })
    const first = p.bays().join() === next.id && p.pins().join() === names
    p.says[mack.id] = FREE; await p.tick()
    check(first && p.bays().join() === both, 'a garage never measured waits for its tile too')
    feat.destroy()

    p = await page({ [mack.id]: TAKEN })
    const shut = p.pins().join() === next.name && feat.shut(mack.id) && !feat.shut(next.id)
    p.says[mack.id] = FREE; await p.tick()
    check(shut && p.bays().join() === both && !feat.shut(mack.id), 'one in the way from the start is closed, and opens when it goes')
    feat.destroy()

    p = await page({}, { answers: false }); await p.again({})
    check(p.bays().join() === both && p.laid.length === 2 && p.pins().join() === names, 'a city without such buildings lays every bay as before')
    feat.destroy()
    let warned = 0
    console.warn = () => { warned++ }
    p = await page({}, { built: false }); await p.again({})
    check(warned === 2 && !p.pins().length && !p.laid.length, `a site whose building holds no bay is measured once and struck off (${warned})`)
    feat.destroy()
  } finally { globalThis.document = had; console.warn = warn }

  // A neighbour that leaves a strip too narrow for a car: no refusal of its own, so the fit has to say who is near.
  const strip = { ground_at: () => 400, top_at: () => 7, feet_at: (x, z) => (under(mack, x, z) ? 491 : 401), world_kind: (x, y, z) => (y <= 400 ? 7 : y <= 490 && under(mack, x, z) ? 9 : 0),
    bay_rooms_at: (x, z, nx, nz, left, right, front, back) => {
      for (let v = front; v <= back; v += 1) for (let u = left; u <= right; u += 1) { const wx = x - u * nz - v * nx, wz = z + u * nx - v * nz, dx = wx / 10 - mack.x, dz = wz / 10 - mack.z, across = Math.abs(dz * mack.nx - dx * mack.nz); if (across > 1.8 && across < 14) return TAKEN }
      return FREE
    } }
  const heard = []
  check(fitBay(mack, strip, [], (r) => heard.push(r)) === null && heard.length === 1 && heard[0].state === TAKEN, `a room cut too short by the building next door says so (${heard.length})`)
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\ngarages: all passed')
