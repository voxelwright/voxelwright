// The vehicle kit wires the engine's flip-back watch (engine/page/flip-back.ts, #1738): the controller runs it each
// frame, F (the get-off key) holds it, and a Flip button offers it. The watch itself is tested by engine/test/flip-back.mjs.
import { readFileSync } from 'node:fs'

const dir = new URL('../vehicles/living/', import.meta.url)
const controller = readFileSync(new URL('controller.ts', dir), 'utf8')
const flip = readFileSync(new URL('flip.ts', dir), 'utf8')
const failures = []
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
check(/createLivingFlip\(ls, placeThing\)/.test(controller) && /flip\.frame\(dt\)/.test(controller), 'the kit runs the flip watch each frame')
check(/new FlipWatch\(/.test(flip) && /actions\.held\(ls\.o\.input, "vehicle"\)/.test(flip) && /button\('flip'/.test(controller), 'the ridden car reads F and the Flip button')
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nflip-wiring ok')
