// Field of view (#1739): wide windows keep the horizontal angle under the cap, 16:9 and narrower are untouched, the
// Settings slider value is kept, and the camera, the opening frustum and Settings all go through the one cap.
//
//   node test/fov.mjs
import { readFileSync } from 'node:fs'
import { FOV_MAX, FOV_MIN, FOV_PREF_KEY, HFOV_CAP_DEG, cappedVerticalFovDeg, effectiveHorizontalFovDeg, loadSavedFov, sanitizeFov, saveFov } from '../page/fov.ts'
import { PREFS } from '../page/save.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e

const DEFAULT = 58
for (const [w, h] of [[956, 440], [844, 390], [1920, 1080], [3384, 1289]]) {
  const h1 = effectiveHorizontalFovDeg(DEFAULT, w / h)
  check(h1 <= HFOV_CAP_DEG + 1e-9, `${w}x${h}: ${DEFAULT} deg vertical shows ${h1.toFixed(1)} deg across (cap ${HFOV_CAP_DEG})`)
}
// A wide phone must read lower than the 103 deg the report saw.
check(effectiveHorizontalFovDeg(DEFAULT, 956 / 440) < 100, '956x440 is no longer fish-eyed')
for (const aspect of [16 / 9, 1.6, 4 / 3, 1, 9 / 16, 0.46]) {
  for (const v of [FOV_MIN, 58, 70, 80, FOV_MAX, 100]) {
    check(near(cappedVerticalFovDeg(v, aspect), v, 1e-9), `aspect ${aspect.toFixed(2)}, ${v} deg: unchanged`)
  }
}
// Past 16:9 the vertical angle only narrows, never grows, and never passes what 16:9 showed across.
for (let v = FOV_MIN; v <= FOV_MAX; v++) {
  let last = cappedVerticalFovDeg(v, 16 / 9)
  const at169 = effectiveHorizontalFovDeg(v, 16 / 9)
  let ok = true
  for (let a = 1.8; a < 4; a += 0.05) {
    const now = cappedVerticalFovDeg(v, a)
    if (now > last + 1e-9 || now > v + 1e-9 || effectiveHorizontalFovDeg(v, a) > Math.max(HFOV_CAP_DEG, at169) + 1e-9) ok = false
    last = now
  }
  if (!ok) check(false, `${v} deg: narrows smoothly past 16:9`)
}
check(failures.length === 0, 'every slider value narrows smoothly past 16:9')
// The driving boost passes through the same cap.
check(effectiveHorizontalFovDeg(DEFAULT + 12, 956 / 440) <= Math.max(HFOV_CAP_DEG, effectiveHorizontalFovDeg(DEFAULT + 12, 16 / 9)) + 1e-9, 'a driving boost on a wide phone stays capped')

// Slider storage round trip.
const map = new Map()
const store = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) }
check(loadSavedFov(store) === null, 'nothing saved: no choice')
for (const v of [FOV_MIN, 58, 73, FOV_MAX]) {
  saveFov(v, store)
  check(loadSavedFov(store) === v, `${v} deg round-trips through storage`)
}
check(saveFov(200, store) === FOV_MAX && loadSavedFov(store) === FOV_MAX, 'too wide is held at the slider end')
check(saveFov(10, store) === FOV_MIN, 'too narrow is held at the slider start')
map.set(FOV_PREF_KEY, 'wide')
check(loadSavedFov(store) === null && sanitizeFov(NaN) === null && sanitizeFov('') === null, 'junk is no choice')
check(Object.hasOwn(PREFS, FOV_PREF_KEY), 'the key is registered with the other preferences')

// Wiring: every route to the screen uses the one cap.
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
const camera = read('../../games/voxels-world/places/sf/main/camera.ts')
const boot = read('../../games/voxels-world/places/sf/main/boot.ts')
const ui = read('../../games/voxels-world/places/sf/main/local-ui.ts')
const controls = read('../page/realm-ui/controls.ts')
check(/scopeZoomFovDeg\(cappedVerticalFovDeg\(baseFov\(\)/.test(camera), 'the camera caps the lens before the scope zooms it')
check(/tanHalfX: Math\.tan\(\(cappedVerticalFovDeg\(fovDeg/.test(boot), 'the opening frustum uses the cap')
check(/loadSavedFov\(\)/.test(boot), 'boot reads the saved choice')
check(/fov: \{[^}]*saveFov/s.test(ui) && /class="fov"/.test(controls), 'Settings has the Field of view slider')

if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nfov: ok')
