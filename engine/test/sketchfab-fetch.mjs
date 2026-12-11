import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_WEAPONS_DIR,
  WEAPON_ROSTER,
  gltfMetersToHandRCells,
  normalizeWeaponId,
  parseSketchfabUid,
  readWeaponsManifest,
  renderCreditsBlock,
  renderDataLicensesBlock,
  upsertMarkedBlock,
  validateLicense,
} from '../sf/sketchfab-fetch.mjs'

describe('sketchfab-fetch pure helpers', () => {
  it('parses Sketchfab UIDs from URLs and raw hex strings', () => {
    const uid = '831519a097d84e079fd8bc4b15e5b57d'
    assert.equal(parseSketchfabUid(uid), uid)
    assert.equal(parseSketchfabUid(uid.toUpperCase()), uid)
    assert.equal(parseSketchfabUid(`https://sketchfab.com/3d-models/ak47-${uid}`), uid)
    assert.equal(parseSketchfabUid(`https://sketchfab.com/3d-models/ak47-${uid}?ref=foo#bar`), uid)
    assert.equal(parseSketchfabUid(`https://sketchfab.com/models/${uid}/embed`), uid)
    assert.equal(parseSketchfabUid(`https://api.sketchfab.com/v3/models/${uid}`), uid)
    assert.equal(parseSketchfabUid('https://example.com/3d-models/ak47-831519a097d84e079fd8bc4b15e5b57d'), null)
    assert.equal(parseSketchfabUid('not-a-uid'), null)
    assert.equal(parseSketchfabUid(''), null)
  })

  it('normalizes all 8 active weapon roster IDs and the rifle alias', () => {
    assert.equal(WEAPON_ROSTER.length, 8)
    for (const w of WEAPON_ROSTER) {
      assert.equal(normalizeWeaponId(w.id), w.id)
    }
    assert.equal(normalizeWeaponId('rifle'), 'ak47')
    assert.equal(normalizeWeaponId('SIXSEVEN'), 'sixSeven')
    assert.equal(normalizeWeaponId('banana'), null)
  })

  it('enforces CC0 / CC-BY license policy and rejects NC/ND/Standard', () => {
    const cc0 = validateLicense({ slug: 'cc0', label: 'CC0 Public Domain', url: 'http://creativecommons.org/publicdomain/zero/1.0/' })
    assert.equal(cc0.ok, true)
    assert.equal(cc0.attributionRequired, false)
    assert.equal(cc0.url.startsWith('https://'), true)

    const by = validateLicense({ slug: 'by', label: 'CC Attribution', url: 'http://creativecommons.org/licenses/by/4.0/' })
    assert.equal(by.ok, true)
    assert.equal(by.attributionRequired, true)

    const bySaBlocked = validateLicense({ slug: 'by-sa', label: 'CC Attribution-ShareAlike' })
    assert.equal(bySaBlocked.ok, false)
    const bySaAllowed = validateLicense({ slug: 'by-sa', label: 'CC Attribution-ShareAlike' }, { allowSa: true })
    assert.equal(bySaAllowed.ok, true)
    assert.ok(bySaAllowed.warning)

    for (const bad of ['by-nc', 'by-nc-sa', 'by-nc-nd', 'by-nd', 'st', 'ed', '']) {
      const res = validateLicense({ slug: bad, label: bad })
      assert.equal(res.ok, false, `expected ${bad} to be rejected`)
    }
    assert.equal(validateLicense(null).ok, false)
  })

  it('converts glTF weapon meters (+X right, +Y up, -Z fwd) to handR 10 cm cells (+X right, -Y fwd, -Z up)', () => {
    assert.deepEqual(gltfMetersToHandRCells([0, 0.09677, -0.6624]), [0, -6.624, -0.9677])
    assert.deepEqual(gltfMetersToHandRCells([0.05, 0.1, -0.3]), [0.5, -3, -1])
  })

  it('upserts CREDITS and DATA-LICENSES attribution blocks idempotently', () => {
    const sample = {
      ak47: {
        weapon: 'ak47',
        file: 'ak47.glb',
        title: 'Ak47',
        author: 'wburton',
        authorUrl: 'https://sketchfab.com/wburton95',
        sourceUrl: 'https://sketchfab.com/3d-models/ak47-831519a097d84e079fd8bc4b15e5b57d',
        license: 'CC BY 4.0',
        licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      },
    }
    const block = renderCreditsBlock(sample)
    const once = upsertMarkedBlock('# Credits\n\nIntro.', block)
    const twice = upsertMarkedBlock(once, block)
    assert.equal(once, twice)
    assert.ok(once.includes('## 3D weapon models (Sketchfab)'))
    assert.ok(once.includes('wburton'))

    const dlBlock = renderDataLicensesBlock(sample)
    const dlOnce = upsertMarkedBlock('# Data licences\n', dlBlock)
    assert.equal(dlOnce, upsertMarkedBlock(dlOnce, dlBlock))
  })
})

describe('shipped normalized weapon GLBs', () => {
  it('validates manifest entries and GLB structure for all imported weapons', () => {
    const manifest = readWeaponsManifest(DEFAULT_WEAPONS_DIR)
    const entries = Object.values(manifest.weapons || {})
    assert.ok(entries.length >= 1, 'expected at least one normalized weapon in engine/sf/weapons/manifest.json')

    for (const e of entries) {
      const glbPath = join(DEFAULT_WEAPONS_DIR, e.file)
      assert.ok(existsSync(glbPath), `missing GLB file for ${e.weapon}: ${glbPath}`)
      const buf = readFileSync(glbPath)
      assert.equal(buf.readUInt32LE(0), 0x46546c67, `${e.file}: invalid glTF magic`)
      assert.equal(buf.readUInt32LE(4), 2, `${e.file}: expected glTF version 2`)
      const jsonLen = buf.readUInt32LE(12)
      const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'))
      const nodeNames = new Set((gltf.nodes || []).map((n) => n.name))
      assert.ok(nodeNames.has('Grip'), `${e.file}: missing Grip anchor node`)
      assert.ok(nodeNames.has('Muzzle'), `${e.file}: missing Muzzle anchor node`)
      assert.ok(e.triangles > 100 && e.triangles <= 20000, `${e.file}: unexpected triangle count ${e.triangles}`)
      assert.ok(e.muzzleMeters[2] < 0, `${e.file}: muzzle should point along -Z in glTF space`)
      assert.ok(e.muzzleCells[1] < 0, `${e.file}: muzzle should point along -Y in handR cell space`)
      assert.ok(['cc0', 'by', 'by-sa'].includes(e.licenseSlug), `${e.file}: unexpected license slug ${e.licenseSlug}`)
    }
  })
})
