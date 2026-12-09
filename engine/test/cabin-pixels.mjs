// The ridden car's cabin look by the size of its cells in the picture (#957, living.ts `cabinSeen`). Its seats and
// dash are cells of 1.25 cm (8 to a 10 cm cell); from the chase camera 6 to 7 m back, drawn at 640 x 360 (render
// scale 0.5 of a 1280 x 720 canvas), a cell is about half a pixel and was 200,000 faces seen through the glass. Checked:
//   - from the chase camera at render scale 0.5 it is left out; at scale 1 (720 rows), shown, it stays drawn, as before;
//   - from the seat (under a metre from the car's middle) it is drawn at every scale down to 0.35;
//   - near the edge it does not come and go: shown, it stays until under 0.8 of a pixel.
//
//   node test/cabin-pixels.mjs
import { cabinSeen } from '../page/living.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
// The page's lens (main/boot.ts `earlyFov`): 70 degrees from top to bottom.
const tanHalf = Math.tan((70 * Math.PI) / 360)
const focal = (rows) => rows / (2 * tanHalf)
const PER = 8
for (const metres of [6, 6.5, 7]) {
  check(!cabinSeen(focal(360), PER, metres * 10, true), `chase camera ${metres} m back at 360 rows: left out (a cell is ${(focal(360) / (PER * metres * 10)).toFixed(2)} px)`)
  check(cabinSeen(focal(720), PER, metres * 10, true), `chase camera ${metres} m back at 720 rows: stays drawn (${(focal(720) / (PER * metres * 10)).toFixed(2)} px)`)
}
for (const rows of [252, 360, 720, 1080]) check(cabinSeen(focal(rows), PER, 8, false), `from the seat at ${rows} rows: drawn`)
const edge = focal(360) / PER // where a cell is exactly one pixel, in 10 cm cells
check(cabinSeen(focal(360), PER, edge * 1.1, true) && !cabinSeen(focal(360), PER, edge * 1.1, false), 'between 0.8 and 1 pixel it stays as it was')
check(!cabinSeen(focal(360), PER, edge * 1.3, true), 'under 0.8 of a pixel, shown, it is left out')

if (failures.length) { console.log(`\nFAILED: ${failures.length}`); process.exit(1) }
console.log('\ncabin-pixels: all checks passed')
