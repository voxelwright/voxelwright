import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LOOK_THEME_IDS } from '../page/looks.ts'

// The existing typeface module selects a font from the page URL at import time.
globalThis.location = new URL('https://realm.invalid/')
const { realmLookOptions, realmPostFx, realmCaptureActions } = await import('../page/realm-ui.ts')
delete globalThis.location

test('each persisted theme selects exactly one of the labelled options', () => {
  for (const id of LOOK_THEME_IDS) {
    const options = realmLookOptions(id)
    assert.deepEqual(options.map(o => o.id), LOOK_THEME_IDS)
    assert.deepEqual(options.map(o => o.label), ['Natural', 'Spider-Verse', 'Ghibli', 'Noir', 'Blueprint', 'Retro 16-Bit', 'Retrowave'])
    assert.deepEqual(options.filter(o => o.checked).map(o => o.id), [id])
  }
})

test('effects follow availability, initial state and reduced motion', () => {
  const callbacks = { onMotionBlur() {}, onDof() {}, onFrameInterp() {} }
  assert.deepEqual(realmPostFx({}, false), [])
  assert.deepEqual(realmPostFx(callbacks, false).map(e => e.checked), [true, false, false])
  const effects = realmPostFx({ ...callbacks, motionBlur: true, dof: true, frameInterp: true }, true)
  assert.deepEqual(effects.map(e => [e.checked, e.disabled]), [[false, true], [true, false], [true, false]])
  assert.deepEqual(effects.map(e => e.change), Object.values(callbacks))
  assert.equal(realmPostFx({ onMotionBlur() {}, motionBlur: false }, false)[0].checked, false)
})

test('footer offers only the capture actions supplied by the page', () => {
  const photo = () => {}, snapshot = () => {}
  assert.deepEqual(realmCaptureActions({}), [])
  assert.deepEqual(realmCaptureActions({ snapshot }), [{ label: 'Share snapshot…', run: snapshot }])
  assert.deepEqual(realmCaptureActions({ photo, snapshot }).map(a => a.run), [photo, snapshot])
})
