// node --test engine/sf/street-frame.test.ts
//
// The camera a street shot asks for against the one it was drawn from (#3024), with no browser.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cappedVerticalFovDeg } from '../page/fov.ts'
import {
  expectedStreetCamera, hasStreetCameraControls, type ObservedStreetCamera, type RequestedStreetCamera, streetShotUrl, verifyStreetCamera,
} from './street-frame.ts'

const NOB_HILL: RequestedStreetCamera = { x: 51412.2, y: 98.3, z: 67021.4, yaw: 1.2, pitch: -0.08, fov: 70 }
const drawn = (change: Partial<ObservedStreetCamera> = {}): ObservedStreetCamera => ({
  eye: [514122, 983, 670214],
  forward: [Math.sin(1.2) * Math.cos(0.08), -Math.sin(0.08), -Math.cos(1.2) * Math.cos(0.08)],
  tanHalf: 0.700208, width: 960, height: 540, ...change,
})

test('a frame at the landing lens is not the 70 degree one asked for', () => {
  assert.throws(() => verifyStreetCamera(NOB_HILL, drawn({ tanHalf: 0.222146 }), 'realm-Nob Hill (1x)'), (e: Error) => {
    assert.match(e.message, /^realm-Nob Hill \(1x\): drawn from the wrong camera \(fov\)/)
    assert.match(e.message, /requested 70\.00° \(tanHalf 0\.700208\), eye \[514122\.000, 983\.000, 670214\.000\], forward \[/)
    assert.match(e.message, /actual {4}25\.05° \(tanHalf 0\.222146\)/)
    return true
  })
})

test('the camera asked for passes at both sizes, with float32 drift and any jitter', () => {
  verifyStreetCamera(NOB_HILL, drawn(), '1x')
  verifyStreetCamera(NOB_HILL, drawn({ width: 1920, height: 1080 }), '2x')
  verifyStreetCamera(NOB_HILL, drawn({ width: undefined, height: undefined }), 'aspect given', 960 / 540)
  const { eye, forward, tanHalf } = drawn()
  const jittered = {
    eye: [Math.fround(eye[0] + 0.02), Math.fround(eye[1]), Math.fround(eye[2])] as const,
    forward: [Math.fround(forward[0]), Math.fround(forward[1]), Math.fround(forward[2])] as const,
    tanHalf: Math.fround(tanHalf), jitter: [0.49, -0.49], width: 960, height: 540,
  }
  verifyStreetCamera(NOB_HILL, jittered, 'float32')
})

test('a wide window is held to the capped lens the page draws', () => {
  const aspect = 3384 / 1289, capped = Math.tan((cappedVerticalFovDeg(70, aspect) * Math.PI) / 360)
  assert.ok(capped < 0.6, `the cap narrows 70 degrees here (${capped})`)
  assert.ok(Math.abs(expectedStreetCamera(NOB_HILL, aspect).tanHalf - capped) < 1e-12)
  verifyStreetCamera(NOB_HILL, drawn({ tanHalf: capped, width: 3384, height: 1289 }), 'wide')
  assert.throws(() => verifyStreetCamera(NOB_HILL, drawn({ width: 3384, height: 1289 }), 'uncapped'), /uncapped: .*\(fov\)/)
})

test('a wrong eye or a wrong way throws and says which', () => {
  verifyStreetCamera(NOB_HILL, drawn({ eye: [514122.04, 983, 670214] }), 'within 5 mm')
  for (const eye of [[514122.06, 983, 670214], [514122, 982.9, 670214], [514122, 983, 670215]] as const) {
    assert.throws(() => verifyStreetCamera(NOB_HILL, drawn({ eye }), 'moved'), /moved: .*\(eye\)/)
  }
  for (const turned of [{ yaw: 1.21 }, { pitch: 0 }, { yaw: 1.2 + Math.PI }]) {
    const { forward } = expectedStreetCamera({ ...NOB_HILL, ...turned })
    assert.throws(() => verifyStreetCamera(NOB_HILL, drawn({ forward }), 'turned'), /turned: .*\(forward\)/)
  }
})

test('numbers that are not finite and a missing aspect throw', () => {
  const broken: Partial<ObservedStreetCamera>[] = [{ eye: [NaN, 983, 670214] }, { forward: [0, Infinity, 0] }, { tanHalf: NaN }]
  for (const change of broken) assert.throws(() => verifyStreetCamera(NOB_HILL, drawn(change), 'broken'), /broken: non-finite drawn camera/)
  for (const change of [{ x: NaN }, { yaw: Infinity }, { fov: NaN }]) {
    assert.throws(() => verifyStreetCamera({ ...NOB_HILL, ...change }, drawn(), 'asked'), /asked: non-finite requested camera/)
  }
  for (const size of [{ width: undefined }, { height: 0 }]) assert.throws(() => verifyStreetCamera(NOB_HILL, drawn(size), 'flat'), /flat: missing or invalid aspect/)
  for (const aspect of [0, -1, NaN, Infinity]) assert.throws(() => verifyStreetCamera(NOB_HILL, drawn(), 'flat', aspect), /flat: missing or invalid aspect/)
})

test('the address opens at the first camera and its lens', () => {
  const read = (extra?: string) => new URL(streetShotUrl('http://127.0.0.1:8000', NOB_HILL, extra)).searchParams
  assert.equal(streetShotUrl('http://127.0.0.1:8000', NOB_HILL, '&shadows=0'),
    'http://127.0.0.1:8000/sf/index.html?intro=0&arrival=0&first=0&fly=1&hour=12.5&street=0&people=0&sound=0&scale=1&at=51412.2,98.3,67021.4&fov=70&shadows=0')
  assert.deepEqual(read().getAll('fov'), ['70'])
  assert.deepEqual(read('&shadows=0&fov=55').getAll('fov'), ['55'])
  assert.deepEqual(read('&drivefov=9').getAll('fov'), ['70'], 'another parameter that ends in fov is not the lens')
})

test('an extra query joins the address whatever it starts with', () => {
  const cases: [extra: string, end: string, fov: string, shadows: string | null][] = [
    ['', '&fov=70', '70', null],
    ['?', '&fov=70', '70', null],
    ['?fov=55', '&fov=55', '55', null],
    ['fov=55', '&fov=55', '55', null],
    ['&fov=55', '&fov=55', '55', null],
    ['shadows=0', '&fov=70&shadows=0', '70', '0'],
    ['?shadows=0&fov=55', '&shadows=0&fov=55', '55', '0'],
    ['&myfov=55', '&fov=70&myfov=55', '70', null],
  ]
  for (const [extra, end, fov, shadows] of cases) {
    const url = streetShotUrl('http://127.0.0.1:8000', { x: 1, y: 2, z: 3, fov: 70 }, extra), read = new URL(url).searchParams
    assert.ok(url.endsWith('&at=1,2,3' + end), `${extra}: ${url}`)
    assert.deepEqual([read.get('at'), read.getAll('fov'), read.get('shadows')], ['1,2,3', [fov], shadows], extra)
  }
})

test('the controls are ready only once all three have setters', () => {
  assert.equal(hasStreetCameraControls(null), false)
  assert.equal(hasStreetCameraControls(undefined), false)
  assert.equal(hasStreetCameraControls({}), false)
  assert.equal(hasStreetCameraControls({ fov: 70, hour: 12.5, flags: 1 }), false, 'dead data properties')
  const partly = { get fov() { return 70 }, set fov(_v) {}, get hour() { return 12.5 }, set hour(_v) {} }
  assert.equal(hasStreetCameraControls(partly), false, 'no flags yet')
  assert.equal(hasStreetCameraControls({ ...partly, get flags() { return 1 } }), false, 'read only')
  const whole = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(partly), flags: { get: () => 1, set() {} } })
  assert.equal(hasStreetCameraControls(whole), true)
  assert.equal(hasStreetCameraControls(Object.create(whole)), true, 'inherited')
  assert.equal(hasStreetCameraControls(Object.create(whole, { fov: { value: 70 } })), false, 'an own property hides the setter')
})
