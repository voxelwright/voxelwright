// with places.inc.js
// A jump off a crest: low, long lens, slow motion only while the car is in the air.
const cam = HILL.P(9.5, -1.3, 0.55), crest = HILL.P(-24, 2, 1.2)
const whole = await d.scene({ hour: 16.6, eye: cam, at: crest, fov: 30, crowd: false })
for (let f = -200; f <= 200; f += 40) d.clear(HILL.at(f), 30)
const car = await d.mount(HILL.at(-165, 0.9), HILL.yaw, { skin: COURIER })
d.pilot(car, HILL.line(-170, 200, 0.9, 4), 34); d.push(car, HILL.yaw, 34)
await d.settle(20_000)
const follow = d.smooth(0.05); let f = -165
await d.film({ id: 'hill', seconds: 4, pre: 2.7, rate: () => (f > -26 && f < 10.5 ? 0.36 : 1), each: (t, dt) => {
  const { p } = d.pos(car); [f] = HILL.where(p)
  d.see(cam, follow(f < -30 ? crest : [p[0], p[1] + 0.2, p[2]], dt), d.lerp(24, 52, d.ease((f + 22) / 28)))
} })
return { whole }
