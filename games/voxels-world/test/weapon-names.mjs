// The SF tool table knows every firearm by the name the wheel and HUD show (#1302). It lived in engine/page/main until
// the SF place moved into the game (#1605); kits/test/weapon-roster-recoil.mjs holds the engine-side tables.
//
//   node --test games/voxels-world/test/weapon-names.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { FIREARM_IDS, WEAPONS } from '../../../kits/combat/combat-tools.ts'

test('the SF tool table knows every firearm by its shown name', () => {
  const table = readFileSync(new URL('../places/sf/main/tools-api.ts', import.meta.url), 'utf8')
  assert.ok(FIREARM_IDS.length >= 5, `expected the firearm roster, got ${FIREARM_IDS.length}`)
  const missing = FIREARM_IDS.filter((id) => {
    const key = new RegExp(`(^|[\\s{[(:])'?${WEAPONS[id].name.replace(/[.]/g, '\\.')}'?\\s*[:,}]`, 'm')
    return !key.test(table)
  }).map((id) => WEAPONS[id].name)
  assert.deepEqual(missing, [], `not in tools-api.ts: ${missing.join(', ')}`)
})
