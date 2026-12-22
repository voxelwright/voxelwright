// with places.inc.js
// A real café and its line of couriers; ours walks to his car. The order comes in as an overlay in the edit.
await d.scene({ hour: 16.4, eye: [MAMAS[0] + 12, 30, MAMAS[1]], at: [MAMAS[0], 26, MAMAS[1]], fov: 50, limit: 20_000 })
const shop = await d.shop("Mama's", MAMAS, { couriers: 5 }), yaw = 170.6
const cam = shop.P(16.4, -3.1, 2.3), look = shop.P(6, -1, 1.8)
d.sitting = false; d.cast = (p) => ({ ...p, name: undefined, says: undefined }) // no name tags on film
d.see(cam, look, 35)
await d.car('valor_duelist', shop.at(8.4, -3.3), yaw, { hex: '#e8480c' })
const taxi = await d.car('paymo', shop.at(8.7, 3), yaw, { hex: '#f7f7f7' }); await d.dressed()
d.scanners()
await d.stand(shop.at(7.6, 0.2), yaw - 90); await e.avatar.use(COURIER); d.hold('Charge')
const whole = await d.settle(20_000); await d.frames(60)
let step = 0
await d.film({ id: 'cafe', seconds: 3.2, each: (t) => {
  d.light(taxi, Math.floor(t * 2.6) % 2 ? [0.6, 0, 0.6] : [0.6, 1, 1])
  if (step === 0 && d.walkTo(shop.at(9.7, 0), 0.6)) step = 1
  if (step === 1 && d.walkTo(shop.at(10, -1.7), 0.6)) step = 2
  d.see(cam, look, 35)
} })
return { whole, shop: shop.name, address: shop.address, step }
