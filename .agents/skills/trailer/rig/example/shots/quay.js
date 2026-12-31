// with places.inc.js
// Over two officers' shoulders: he comes at the roadblock, sees it and swings for the water. (He bails out at 2.9 s, after the cut: give the shot more frames in film.json to keep it.)
const eye = QUAY.P(48.4, 2.75, 2), look = QUAY.P(100, 3.4, 1.35), cruiser = 'caliber_hawk_patrol'
const whole = await d.scene({ hour: 17.75, rain: 0.45, eye, at: look, fov: 13.5, crowd: false })
const car = await d.mount(QUAY.at(150, 4), QUAY.yaw - 180, { skin: COURIER })
const block = [], tail = []
for (const [f, r, turn] of [[60, 9.5, 62], [57.5, 3.2, 246], [59, -3.4, 66]]) block.push(await d.car(cruiser, QUAY.at(f, r), QUAY.yaw + turn))
for (const [f, r] of [[159, 4], [169, 0.6]]) tail.push(await d.car(cruiser, QUAY.at(f, r), QUAY.yaw - 180))
await d.dressed(); for (const c of [...block, ...tail]) d.light(c, [0, 0, 1], true)
d.officer(QUAY.at(55, 1.72), { rifle: true, helmet: true }); d.officer(QUAY.at(55.5, 4.05)); d.officer(QUAY.at(56.2, -3.4), { rifle: true })
d.pilot(car, QUAY.line(150, 40, (f) => 4 + Math.max(0, 110 - f) ** 2 / 110), 21); d.push(car, QUAY.yaw - 180, 16)
tail.forEach((c, i) => { d.pilot(c, QUAY.line(190, 88, 4 - i * 3.4, 4), 20.5); d.push(c, QUAY.yaw - 180, 16) })
const follow = d.smooth(0.3); let out = null
await d.film({ id: 'quay', seconds: 3.2, pre: 0.45, each: (t, dt) => {
  const { p } = d.pos(car), [f, r] = QUAY.where(p)
  if (out === null && r > 10.5) { out = t; e.input.tap('KeyF') }
  d.stepSquad(dt, [p[0], p[1] - 0.9, p[2]], t > 1.4)
  const [x, , z] = QUAY.P(d.lerp(90, f, 0.5), 3.4 + (r - 4) * 0.45)
  d.see(eye, follow([x, look[1], z], dt), d.lerp(14.5, 12.5, d.ease(t / 2.4)))
} })
return { whole, out }
