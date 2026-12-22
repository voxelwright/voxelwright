# Staging a shot

A shot is a script that runs in the page with `d` (the director) and `e` (`globalThis.engine`). Metres, seconds and degrees. Yaw is clockwise from north; x is east, z is south. Its first line may name files to put before it: `// with places.inc.js`.

## The shape of every shot

```js
// with places.inc.js
const S = d.set([49165.4, 66919.8], -9)                   // a street: f metres along it, r metres to its right
const cam = S.P(9.5, -1.3, 0.55), first = S.P(-24, 2, 1.2) // points over its ground
const whole = await d.scene({ hour: 16.6, eye: cam, at: first, fov: 30, crowd: false })
const car = await d.mount(S.at(-165, 0.9), S.yaw)          // the player, driving
d.pilot(car, S.line(-170, 200, 0.9), 34); d.push(car, S.yaw, 34)
await d.settle(20_000)
await d.film({ id: 'hill', seconds: 4, pre: 2.7, rate: (f, t) => 1, each: (t, dt, f) => { d.see(cam, d.pos(car).p, 40) } })
return { whole }
```

- `whole: false` means the city was not all there. Take it again before judging the shot.
- `pre` runs unseen seconds first, so that the first filmed frame is already moving. The same `minute` gives the same street.
- Return numbers you need for the next take: when he jumped, where the car was. It is quicker than guessing from frames.
- In `each`, `t` is world time and `f` is the film's frame. Time a hit for the song by `f`, and a movement by `t`.

## Finding a place

`/bay/places.json` in the built city lists shops with their positions. For a street, shoot `d.still('a')` from four or five points and heights, tile them, and choose. Note the point and the yaw in `places.inc.js` once and use `d.set` for the rest.

## Kinds of shot

| Shot | How |
| --- | --- |
| Car passes the lens | `d.pilot` along `S.line`, then `d.push` to give it speed at once. A fixed camera and `d.smooth(0.05)` on where it looks. |
| Jump off a crest | As above, `rate` 0.36 only while the car is between two values of f. The lens widens as the car comes near. |
| Chase | Two cruisers (`caliber_hawk_patrol`) piloted on the same line, 9 to 14 m apart. `d.light(car, [0, 0, 1], true)` for strobes. |
| Roadblock | Three cruisers across the road at different angles, `d.officer` behind them, `d.stepSquad(dt, man, hot)` in every frame. |
| Bail-out | `e.input.tap('KeyF')` while the car is moving. `d.me()` follows the tumble. The car keeps going by itself. |
| Gunfight | `d.stand`, `d.hold('AK47')`, then in every frame `d.gun.aim(target)` and `d.gun.pull(true)`. `d.glint = 0.42` for a close lens. |
| Something heavy falls | `e.strike(cells, radius, true)` cuts it, and the game's physics drops it. Find the piece in `e.falling.list()` by its place and size. |
| Café with couriers | `d.shop("Mama's", [x, z], { couriers: 5 })` gives the front as `P(out, along, up)`. |
| Robotaxis | `d.car('paymo', …)` and `d.scanners()`. `taxi.stuck = true` turns its scanner amber. |
| Hours in seconds | Film one long take with a fixed lens, then `rig/lapse.py`: cars leave trails and it eases down into real time. |

## What the page will not do for you

- Loading a scene resets the world. Whatever you add with `e.falling.add` yourself, take away through `d.strike.push(() => piece.destroy())`.
- The street's own cars drive into your set. `d.clear` them before the take, and again in `each` for a long one.
- A car going into the Bay makes its own splash (#2362), then the shore move takes the player away after about a second. Over water `QUAY.P` counts height from the sea floor: give the camera's height as a number.
- Names and speech float over people: `d.cast = (p) => ({ ...p, name: undefined, says: undefined })` takes them off.
- The street's cars, police or not, are hit by falling structures. A piece may still miss a car placed by hand. `e.alive.hit` and `e.alive.kick` on the frame they meet do what the fall should have done.
- A car stands on its lowest point after `d.lay`. Lay it again after `d.dressed()`.
- After changing a file in `lib/`, `film.mjs lib` loads it. After a strange state, `film.mjs reopen` loads the page again.
