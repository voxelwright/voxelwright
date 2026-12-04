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

test('effects follow availability and initial state; motion blur is the Graphics strength fader, not a Look checkbox', () => {
  const callbacks = { onDof() {}, onFrameInterp() {} }
  assert.deepEqual(realmPostFx({}), [])
  assert.deepEqual(realmPostFx(callbacks).map(e => e.checked), [false, false])
  const effects = realmPostFx({ ...callbacks, dof: true, frameInterp: true })
  assert.deepEqual(effects.map(e => [e.id, e.checked]), [['dof', true], ['frameInterp', true]])
  assert.deepEqual(effects.map(e => e.change), Object.values(callbacks))
  assert.equal(realmPostFx({ onMotionBlur() {}, motionBlur: true }).length, 0, 'no motion blur checkbox')
})

test('footer offers only the capture actions supplied by the page', () => {
  const photo = () => {}, snapshot = () => {}
  assert.deepEqual(realmCaptureActions({}), [])
  assert.deepEqual(realmCaptureActions({ snapshot }), [{ label: 'Share snapshot…', run: snapshot }])
  assert.deepEqual(realmCaptureActions({ photo, snapshot }).map(a => a.run), [photo, snapshot])
})
