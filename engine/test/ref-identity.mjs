// CPU checks for the reference-identity check (#584, sf/ref-identity.mjs): the metadata half on the titles of the old
// patrol photos (six Ford Mustang GTs for a Chevrolet Camaro: the fault), on the new ones and on a title that names no
// car; and the image half's verdict on synthetic SigLIP rows. No model, no files. The scorer itself runs when refs change.
import assert from 'node:assert/strict'
import { CANDIDATES, consensus, imageVerdict, metadataFaults, namedCars, REAL_CARS, titleVerdict } from '../sf/ref-identity.mjs'

const ok = (name) => console.log(`  ok   ${name}`)

const MUSTANGS = [
  'File:2018 Ford Mustang GT V8 5.0 facelift Front (1).jpg',
  'File:2020 Ford Mustang 5.0 GT V8 in Shadow Black, front right, 06-23-2024.jpg',
  'File:2019 Ford Mustang GT 5.0 facelift Rear.jpg',
].map((title, i) => ({ file: `photo-${i}.jpg`, title }))
const CAMAROS = [
  'File:2019 Chevrolet Camaro 2SS, front 11.9.19.jpg',
  'File:Chevrolet Camaro SS 6.2L Alpha FL Dark Shadow Gray (1).jpg',
  'File:2019 Chevrolet Camaro SS Coupe, Cleveland Auto Show.jpg',
].map((title, i) => ({ file: `photo-${i}.jpg`, title }))

// ── The candidates and the declared cars ──
{
  const keys = CANDIDATES.map((c) => c.key)
  assert.equal(new Set(keys).size, keys.length, 'a candidate is listed twice')
  for (const [id, r] of Object.entries(REAL_CARS)) assert.ok(keys.includes(r.key), `${id}'s car is not a candidate`)
  for (const rival of ['mustang', 'camaro', 'challenger', 'corvette']) assert.ok(keys.includes(rival), `${rival} is a near rival the check must tell apart`)
  ok('every declared car is a candidate, beside its near rivals')
}

// ── Metadata ──
{
  assert.deepEqual(namedCars('File:2018 Ford Mustang GT V8 5.0 facelift Front (1).jpg'), ['mustang'])
  assert.deepEqual(namedCars('File:2022 BMW X3 M Sport xDrive20d - Black Sapphire, Front.jpg'), ['x3'])
  assert.deepEqual(namedCars('File:Porsche 911 992.1 Turbo S (US-spec) Arctic Grey 02.jpg'), ['911'])
  assert.deepEqual(namedCars('File:DSC 0139 (27802324939).jpg'), [], 'a camera name names no car')
  assert.deepEqual(namedCars('File:Mustang Max 3.jpg'), ['mustang'], 'whole words only: "x3" is not in "Max 3"')
  ok('titles name cars by whole words')

  const old = metadataFaults('patrol', MUSTANGS)
  assert.equal(old.filter((f) => /names mustang, not the Chevrolet Camaro/.test(f)).length, 3, 'each Mustang title is a fault')
  assert.ok(old.some((f) => /only 0 of 3 photo titles name/.test(f)))
  assert.deepEqual(metadataFaults('patrol', CAMAROS), [], 'the Camaro photos pass')
  ok("the old patrol photos (Ford Mustang GTs) fail, the Camaro photos pass")

  // A title that names no car is not a fault while enough of the others name it (furia's DSC 0139).
  const furia = [{ file: 'a.jpg', title: 'File:Lamborghini Diablo SV 1998 2.jpg' }, { file: 'b.jpg', title: 'File:Lamborghini Diablo SV 1998 1.jpg' }, { file: 'c.jpg', title: 'File:DSC 0139 (27802324939).jpg' }]
  assert.deepEqual(metadataFaults('furia', furia), [])
  assert.equal(titleVerdict(furia[2].title, 'diablo').status, 'unnamed')
  // Mostly unnamed is unverified, which fails.
  assert.ok(metadataFaults('furia', [furia[0], furia[2], { file: 'd.jpg', title: 'File:IMG 1.jpg' }]).some((f) => /only 1 of 3/.test(f)))
  ok('an unnamed title is not a fault, a mostly unnamed set is')

  // The registry's own `wheels.oem.car` must name the car that is built (the wheel-fit pass took the photos' car).
  assert.ok(metadataFaults('patrol', CAMAROS, 'Ford Mustang GT Performance Pack (S550 facelift, 2018-)').some((f) => /wheels\.oem\.car/.test(f)))
  assert.deepEqual(metadataFaults('patrol', CAMAROS, 'Chevrolet Camaro SS 1LE (2019-, facelift)'), [])
  assert.ok(metadataFaults('nonesuch', CAMAROS).some((f) => /no real car is declared/.test(f)))
  ok('an oem.car that names another model is a fault')
}

// ── Image ──
{
  const row = (key, p = 0.95) => CANDIDATES.map((c) => (c.key === key ? p : (1 - p) / (CANDIDATES.length - 1)))
  const renders = ['camaro', 'camaro', 'corvette', 'camaro'].map((k, i) => ({ file: `r${i}.png`, probs: row(k) }))
  assert.equal(consensus(renders.map((r) => r.probs)).key, 'camaro', 'one odd render does not move the consensus')

  const mustangs = [1, 2, 3, 4, 5, 6].map((i) => ({ file: `p${i}.jpg`, probs: row('mustang', 0.999) }))
  const old = imageVerdict('patrol', mustangs, renders)
  assert.equal(old.wrong, 6)
  assert.ok(old.faults.some((f) => /6 of 6 photos read as another car than the renders' camaro/.test(f)))

  const camaros = [1, 2, 3, 4, 5, 6].map((i) => ({ file: `p${i}.jpg`, probs: row('camaro', 0.99) }))
  assert.deepEqual(imageVerdict('patrol', camaros, renders).faults, [])
  // A third of the photos may misread (a rear view taken for a rival); more fail.
  const mixed = (n) => camaros.map((p, i) => (i < n ? { ...p, probs: row('corvette', 0.8) } : p))
  assert.deepEqual(imageVerdict('patrol', mixed(2), renders).faults, [], '2 of 6 is within a third')
  assert.equal(imageVerdict('patrol', mixed(3), renders).faults.length, 1, '3 of 6 is not')
  // Renders of another car than the declared one are a fault of their own.
  assert.ok(imageVerdict('patrol', camaros, renders.map((r) => ({ ...r, probs: row('mustang') }))).faults.some((f) => /the renders read as mustang, not the declared/.test(f)))
  ok('the image verdict fails photos of another car and passes the same car')
}

console.log('ref-identity: ok')
