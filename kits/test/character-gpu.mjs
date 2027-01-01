// Real WebGPU skinned character check: exercises `characters.ts` shader compilation, GPU buffer/texture
// upload, live draw into the shared TBDR overlay pass, hot-swap re-import (Bug 2), corrupt-texture
// error-scope & buffer cleanup (Bug 3), vault-clip gating (Regression 4), phone reading staying skinned, and a crowd
// past the draw budget with no voxel figures, nearest drawn first, varied heights and phases (#1097), in headless
// Chrome with the shipped character packs. Set CHARACTER_BASE to a local revision for GPU timing.
//
//   node ../kits/test/character-gpu.mjs
import { checkCharacters } from '../characters/check.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve, shotBuffer, start, still } from '../../engine/test/kit.mjs'
import { mirrorPage } from '../../engine/test/lib/mirror.ts'
import { parseGlbCharacter, writeCharacterPack } from '../../engine/page/character-format.ts'

/** Builds a self-contained rigged glTF 2.0 `.glb` with a chosen RGB albedo and clips (`Idle`, `Walk`, `Vault Step`). */
function buildSyntheticGlb({ color = [0.95, 0.15, 0.12, 1], withVault = true, corruptImage = false } = {}) {
  const s = 1.0
  const boxes = [
    { min: [-0.18 * s, -0.5 * s, -0.14 * s], max: [0.18 * s, 0.05 * s, 0.14 * s], joint: 0 },
    { min: [-0.24 * s, 0.05 * s, -0.16 * s], max: [0.24 * s, 0.5 * s, 0.16 * s], joint: 1 },
  ]
  const posArr = [], nrmArr = [], uvArr = [], jntArr = [], wgtArr = []
  const pushQuad = (a, b, c, d, n, j) => {
    const verts = [a, b, c, a, c, d]
    const uvs = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]]
    for (let i = 0; i < 6; i++) {
      posArr.push(...verts[i]); nrmArr.push(...n); uvArr.push(...uvs[i])
      jntArr.push(j, 0, 0, 0); wgtArr.push(1, 0, 0, 0)
    }
  }
  for (const bx of boxes) {
    const [x0, y0, z0] = bx.min, [x1, y1, z1] = bx.max, j = bx.joint
    pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], j)
    pushQuad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], j)
    pushQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], j)
    pushQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], j)
    pushQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], j)
    pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], j)
  }
  const nodes = [
    { name: 'Root', translation: [0, 0.5 * s, 0], children: [1, 5] },
    { name: 'mixamorigHips', translation: [0, 0, 0], children: [2, 3, 4] },
    { name: 'mixamorigSpine', translation: [0, 0.1 * s, 0], children: [6] },
    { name: 'mixamorigLeftArm', translation: [0.2 * s, 0.25 * s, 0] },
    { name: 'mixamorigRightArm', translation: [-0.2 * s, 0.25 * s, 0], children: [7] },
    { name: 'BodyMesh', mesh: 0, skin: 0 },
    { name: 'mixamorigHead', translation: [0, 0.35 * s, 0] },
    { name: 'mixamorigRightHand', translation: [-0.18 * s, -0.2 * s, 0] },
  ]
  const ibms = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.1 * s, 0, 1,
  ])
  const times = new Float32Array([0, 1.0])
  const qId = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1])

  const chunks = [], bufferViews = [], accessors = []
  let byteOffset = 0
  const addAcc = (typed, type, compType) => {
    const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    const pad = (4 - (raw.byteLength % 4)) % 4
    const bvIdx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength })
    chunks.push(raw)
    if (pad) chunks.push(new Uint8Array(pad))
    byteOffset += raw.byteLength + pad
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type]
    const accIdx = accessors.length
    accessors.push({ bufferView: bvIdx, componentType: compType, count: typed.length / comps, type })
    return accIdx
  }

  const posAcc = addAcc(new Float32Array(posArr), 'VEC3', 5126)
  const nrmAcc = addAcc(new Float32Array(nrmArr), 'VEC3', 5126)
  const uvAcc = addAcc(new Float32Array(uvArr), 'VEC2', 5126)
  const jntAcc = addAcc(new Uint16Array(jntArr), 'VEC4', 5123)
  const wgtAcc = addAcc(new Float32Array(wgtArr), 'VEC4', 5126)
  const ibmAcc = addAcc(ibms, 'MAT4', 5126)
  const timeAcc = addAcc(times, 'SCALAR', 5126)
  const rotAcc = addAcc(qId, 'VEC4', 5126)

  const images = []
  const textures = []
  const mat = { name: 'suit', pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0, roughnessFactor: 0.7 } }
  if (corruptImage) {
    const junk = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef])
    const pad = (4 - (junk.byteLength % 4)) % 4
    const bvIdx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: junk.byteLength })
    chunks.push(junk)
    if (pad) chunks.push(new Uint8Array(pad))
    byteOffset += junk.byteLength + pad
    images.push({ bufferView: bvIdx, mimeType: 'image/png' })
    textures.push({ source: 0 })
    mat.pbrMetallicRoughness.baseColorTexture = { index: 0 }
  }

  const animations = [
    { name: 'Idle', samplers: [{ input: timeAcc, output: rotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
    { name: 'Walk', samplers: [{ input: timeAcc, output: rotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
  ]
  if (withVault) {
    animations.push({ name: 'Vault Step', samplers: [{ input: timeAcc, output: rotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] })
  }

  const gltf = {
    asset: { version: '2.0', generator: 'voxelwright-gpu-test' },
    scene: 0, scenes: [{ nodes: [0] }], nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc, JOINTS_0: jntAcc, WEIGHTS_0: wgtAcc }, material: 0 }] }],
    skins: [{ joints: [1, 2], inverseBindMatrices: ibmAcc }],
    materials: [mat], images, textures, animations, bufferViews, accessors,
    buffers: [{ byteLength: byteOffset }],
  }
  const binBuf = Buffer.concat(chunks)
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = (4 - (jsonBuf.byteLength % 4)) % 4
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)])
  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(totalLen, 8)
  out.writeUInt32LE(jsonBuf.byteLength, 12); out.writeUInt32LE(0x4e4f534a, 16)
  jsonBuf.copy(out, 20)
  const binHdrOff = 20 + jsonBuf.byteLength
  out.writeUInt32LE(binBuf.byteLength, binHdrOff); out.writeUInt32LE(0x004e4942, binHdrOff + 4)
  binBuf.copy(out, binHdrOff + 8)
  return out
}

function packSyntheticChr(opts) {
  const glb = buildSyntheticGlb(opts)
  const asset = parseGlbCharacter(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), { name: 'test-hero' })
  return Array.from(writeCharacterPack(asset))
}

async function countChangedPixels(page, pngA, pngB) {
  return page.evaluate(async ([a, b]) => {
    const read = async (png) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
      const ctx = new OffscreenCanvas(640, 360).getContext('2d')
      ctx.drawImage(bitmap, 0, 0, 640, 360)
      bitmap.close()
      return ctx.getImageData(0, 0, 640, 360).data
    }
    const [p, q] = [await read(a), await read(b)]
    // Sample central character viewport region (x 200..440, y 140..355) so sky/horizon changes never drown out avatar pixels
    let changed = 0, dR = 0, dB = 0
    for (let y = 140; y < 355; y++) {
      for (let x = 200; x < 440; x++) {
        const i = (y * 640 + x) * 4
        const diff = Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])
        if (diff > 45) {
          changed++
          dR += q[i] - p[i]
          dB += q[i + 2] - p[i + 2]
        }
      }
    }
    return { changed, avgDR: changed ? dR / changed : 0, avgDB: changed ? dB / changed : 0 }
  }, [pngA.toString('base64'), pngB.toString('base64')])
}

const waitFrames = (page, n = 4) => page.evaluate(async (count) => {
  for (let i = 0; i < count; i++) await new Promise((r) => requestAnimationFrame(r))
}, n)

/** Steps onto feet on a sunlit street. */
const standOnStreet = async (page) => {
  await page.waitForFunction(() => typeof globalThis.engine?.ground === 'function' && !!globalThis.engine.avatar)
  await page.evaluate(() => {
    const e = globalThis.engine
    e.hour = 13.5
    e.pose.x = 76; e.pose.z = 408.3; e.pose.y = e.ground(76, 408.3) + 3
    e.pose.yaw = Math.PI / 2; e.pose.pitch = -0.14
    e.me.walk(true)
    e.me.standOff = 0
  })
  await page.waitForFunction(() => Boolean(globalThis.engine.me.feet), null, { timeout: 15_000 })
  await still(page)
}

const { browser, city, check, failures, finish, url, page: blank } = await start()
try {
  const page = await city('scale=0.5&fire=0&people=0&rest=0&vol_clouds=0&froxel_fog=0', { beforeGoto: (p) => mirrorPage(p.context()) })
  const consoleErrors = []
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    // The failed-load check asks for this one character on purpose and gets a 404 for it; any other error counts.
    if (m.text().includes('status of 404') && m.location().url.endsWith('/characters/missing-test.chr')) return
    consoleErrors.push(m.text())
  })

  await standOnStreet(page)

  // 1. Default `/city` loads the shipped rigged player avatar without `?avatar=`; clearing & unloading draws 0 voxel boxes (Regression 4: no auto-vault)
  await page.waitForFunction(() => globalThis.engine.avatar.status().playerAvatar === 'player-one' && globalThis.engine.avatar.status().drawnInstances === 1, null, { timeout: 60_000 })
  const cityInit = await page.evaluate(() => ({
    playerAvatar: globalThis.engine.avatar.status().playerAvatar,
    drawnPeople: globalThis.engine.folk.drawn.people,
    drawnBoxes: globalThis.engine.folk.drawn.boxes,
  }))
  check(cityInit.playerAvatar === 'player-one' && cityInit.drawnPeople === 1 && cityInit.drawnBoxes === 0,
    `default /city auto-equips rigged player avatar with 0 voxel boxes (${cityInit.playerAvatar}, ${cityInit.drawnPeople} people, ${cityInit.drawnBoxes} boxes)`)
  await page.evaluate(() => {
    globalThis.engine.avatar.clear()
    globalThis.engine.avatar.unload()
  })
  await waitFrames(page, 6)
  const init = await page.evaluate(() => ({
    hasVault: !!globalThis.engine.me.takes().vaultStep,
    loaded: globalThis.engine.avatar.status().loadedModels.length,
    drawnPeople: globalThis.engine.folk.drawn.people,
    drawnBoxes: globalThis.engine.folk.drawn.boxes,
  }))
  check(init.loaded === 0 && init.hasVault === false && init.drawnPeople === 0 && init.drawnBoxes === 0,
    `unclaimed player draws 0 voxel boxes and has takes().vaultStep === false (${init.loaded} models, ${init.drawnPeople} people, ${init.drawnBoxes} boxes)`)

  const emptyShot = await shotBuffer(page)

  // 2. Upload red synthetic CHR1 via real WebGPU pipeline and verify live draw + real RGB pixels changed
  const redChr = packSyntheticChr({ color: [0.95, 0.12, 0.10, 1], withVault: true })
  const redInfo = await page.evaluate(async (bytes) => {
    const file = new File([new Uint8Array(bytes)], 'test-hero.chr', { type: 'application/octet-stream' })
    const info = await globalThis.engine.avatar.loadFile(file, { equip: true })
    return { id: info.id, tris: info.triangles, clips: info.clips, hasVault: !!globalThis.engine.me.takes().vaultStep }
  }, redChr)
  await waitFrames(page, 6)
  const redStats = await page.evaluate(() => globalThis.engine.avatar.status())
  const redShot = await shotBuffer(page)
  const vsEmpty = await countChangedPixels(page, emptyShot, redShot)
  check(redStats.drawnInstances === 1 && redStats.drawnTriangles === 24, `real WebGPU skinned draw ran (${redStats.drawnInstances} inst, ${redStats.drawnTriangles} tris)`)
  check(vsEmpty.changed > 80, `skinned avatar visibly renders RGB pixels over empty street (${vsEmpty.changed} px)`)
  check(redInfo.hasVault === true, 'takes().vaultStep flips true when equipped avatar includes Vault Step')

  // 3. Bug 2 regression: hot-swap the SAME slug ("test-hero") with a bright blue model without page reload
  const blueChr = packSyntheticChr({ color: [0.08, 0.25, 0.98, 1], withVault: false })
  await page.evaluate(async (bytes) => {
    const file = new File([new Uint8Array(bytes)], 'test-hero.chr', { type: 'application/octet-stream' })
    await globalThis.engine.avatar.loadFile(file, { equip: true })
  }, blueChr)
  await waitFrames(page, 6)
  const blueState = await page.evaluate(() => ({
    st: globalThis.engine.avatar.status(),
    hasVault: !!globalThis.engine.me.takes().vaultStep,
  }))
  const blueShot = await shotBuffer(page)
  const vsRed = await countChangedPixels(page, redShot, blueShot)
  check(
    blueState.st.loadedModels.length === 1 && vsRed.changed > 80 && vsRed.avgDR < -20 && vsRed.avgDB > 20,
    `re-importing same slug replaces GPU model in place (${vsRed.changed} px shifted red->blue: dR=${vsRed.avgDR.toFixed(0)}, dB=${vsRed.avgDB.toFixed(0)}, ${blueState.st.loadedModels.length} model cached)`,
  )
  check(blueState.hasVault === false, 'takes().vaultStep updates to false when replacement avatar lacks Vault Step')

  // Finish a boot-time download after another character was explicitly equipped.
  // Use the real loader and GPU model so the check catches a stale renderer assignment.
  await page.route('**/characters/late-query.chr', async route => {
    await page.evaluate(() => globalThis.engine.avatar.use('test-hero'))
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(redChr) })
  })
  const later = await page.evaluate(async () => {
    const e = globalThis.engine
    await e.folk.characters.setPlayerAvatar('late-query')
    const status = e.avatar.status()
    return { equipped: status.playerAvatar, loaded: status.loadedModels.some(m => m.id === 'late-query') }
  })
  check(later.loaded && later.equipped === redInfo.id, 'a late query model loads without replacing the selected driver')

  // 4. Reading a phone keeps the skinned character (#1059: it used to hand the player back to the voxel figure).
  await page.evaluate(() => { globalThis.engine.me.phoneReading = true })
  await waitFrames(page, 4)
  const phone = await page.evaluate(() => ({ drawn: globalThis.engine.avatar.status().drawnInstances, declined: globalThis.engine.avatar.status().declined }))
  check(phone.drawn === 1 && !Object.keys(phone.declined ?? {}).length, `the player stays skinned while reading a phone (${phone.drawn} drawn, declined ${JSON.stringify(phone.declined)})`)
  await page.evaluate(() => { globalThis.engine.me.phoneReading = false })
  await waitFrames(page, 4)

  // Settings holds the game, the character's clip with it (#1135: it ran on in place behind the menu).
  const clipTime = () => page.evaluate(() => globalThis.engine.avatar.status().activePlayerTime)
  await page.evaluate(() => { globalThis.closeTestSettings = globalThis.engine.input.push({ name: 'settings', solid: true, text: true, still: true }) })
  await waitFrames(page, 4)
  const held = [await clipTime()]
  for (const ms of [370, 260]) { await page.waitForTimeout(ms); await waitFrames(page, 2); held.push(await clipTime()) }
  check(await page.evaluate(() => globalThis.engine.menuPaused) && held.every((t) => t === held[0]), `the player's clip stands still while Settings is open (${held.join(', ')} s)`)
  // Closed again it goes on from there: not from where the wall clock has got to.
  const resumed = await page.evaluate(async () => {
    const e = globalThis.engine, began = performance.now()
    globalThis.closeTestSettings()
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
    return { time: e.avatar.status().activePlayerTime, ran: (performance.now() - began) / 1000 }
  })
  // (The synthetic clips are one second long and loop.)
  const went = (resumed.time - held[0] + 1) % 1
  check(went > 0 && went <= resumed.ran + 0.05, `closing Settings carries the clip on from where it stopped (+${went.toFixed(3)} s in ${resumed.ran.toFixed(3)} s)`)

  // 5. Bug 3 regression: corrupt texture rejects cleanly, pops error scope, and leaves GPU healthy for next load
  const corruptChr = packSyntheticChr({ color: [1, 1, 1, 1], corruptImage: true })
  const corruptResult = await page.evaluate(async (bytes) => {
    let rejected = false
    try {
      const file = new File([new Uint8Array(bytes)], 'broken-hero.chr', { type: 'application/octet-stream' })
      await globalThis.engine.avatar.loadFile(file, { equip: false })
    } catch {
      rejected = true
    }
    const dev = globalThis.engine.gpu.device
    dev.pushErrorScope('validation')
    await dev.queue.onSubmittedWorkDone()
    const scopeErr = await dev.popErrorScope()
    return { rejected, scopeErr: scopeErr?.message ?? null, drawn: globalThis.engine.avatar.status().drawnInstances }
  }, corruptChr)
  check(corruptResult.rejected && corruptResult.scopeErr === null && corruptResult.drawn === 1, 'corrupt texture upload rejects cleanly without dangling WebGPU error scopes or breaking rendering')

  // 6. Clearing avatar resets takes().vaultStep & stops skinned draws without drawing voxel boxes
  await page.evaluate(() => globalThis.engine.avatar.clear())
  await waitFrames(page, 4)
  const cleared = await page.evaluate(() => ({
    drawn: globalThis.engine.avatar.status().drawnInstances,
    hasVault: !!globalThis.engine.me.takes().vaultStep,
    boxes: globalThis.engine.folk.drawn.boxes,
  }))
  check(cleared.drawn === 0 && cleared.hasVault === false && cleared.boxes === 0, 'avatar.clear() stops skinned draws with 0 voxel boxes')

  // #1405. Exercise the actual one-clip-per-frame lending queue on two shipped
  // rigs. A moving NPC must be able to change actions without losing the run.
  await page.evaluate(async () => {
    const e = globalThis.engine, look = e.view()
    await e.avatar.use('/characters/resident-05-dog-walker.chr')
    await e.avatar.setNpc(1405, '/characters/npc-s01-sfpd-patrol.chr')
    const x = look.eye[0] + look.forward[0] * 48, z = look.eye[2] + look.forward[2] * 48
    const npc = { seed: 1405, at: [x, e.feet(x, z), z], yaw: 0, walking: 1, running: 1, pace: 32,
      weaponAnim: { tool: 'rifle', ads: true, fireAge: Infinity } }
    globalThis.motionNpc = npc
    e.folk.from.push(() => [npc])
  })
  await page.waitForFunction(() => {
    const a = globalThis.engine.folk.characters.animOf(1405)
    return a && a.asset.clipAliases.rifleFire !== undefined && a.upperClip === a.asset.clipAliases.rifleAim
  }, null, { timeout: 30_000 })
  await page.evaluate(() => { globalThis.motionNpc.weaponAnim.fireAge = 0.05 })
  await waitFrames(page, 3)
  const runningShot = await page.evaluate(() => {
    const e = globalThis.engine, a = e.folk.characters.animOf(1405)
    e.folk.from.pop()
    e.avatar.clear()
    return a.activeClip === a.asset.clipAliases.run && a.upperClip === a.asset.clipAliases.rifleFire
  })
  check(runningShot, '#1405 an NPC wearing the patrol rig keeps running while switching from aim to fire')

  // The same resident seeds keep their models as people enter and leave the near draw range.
  const slugs = ['resident-01-test', 'resident-02-test']
  const chef = 'npc-s05-street-chef'
  const loads = []
  await page.route('**/characters/*.chr', async route => {
    const slug = new URL(route.request().url()).pathname.split('/').at(-1).replace(/\.chr$/, '')
    loads.push(slug)
    if (slug === 'missing-test') return route.fulfill({ status: 404, body: 'gone' })
    await route.fulfill({ body: Buffer.from(slug === slugs[0] ? redChr : blueChr), contentType: 'application/octet-stream' })
  })
  await page.evaluate(({ slugs, chef }) => {
    const e = globalThis.engine
    const look = e.view()
    const make = (seed, stride, sfResident) => {
      const x = look.eye[0] + look.forward[0] * 42 + look.right[0] * stride
      const z = look.eye[2] + look.forward[2] * 42 + look.right[2] * stride
      return { seed, sfResident, at: [x, e.feet(x, z), z], yaw: e.pose.yaw + Math.PI }
    }
    // A remote player in a shared world (presence.ts) wears the player's character by `avatar`, loaded when first seen.
    const people = [make(0, -15, true), make(1, 15, true), make(2, 0, false),
      { ...make(3, 0, false), sfSpecialist: chef }, { ...make(4, 30, false), avatar: 'remote-player-test' }]
    e.folk.from.push(() => people)
    e.folk.characters.setResidentRoster(slugs, [chef])
    globalThis.characterTestResidents = people
  }, { slugs, chef })
  await page.waitForFunction(() => globalThis.engine.avatar.status().drawnInstances === 5, null, { timeout: 25_000 })
  // (The remote player stands there in the default body until their own has come, #2447.)
  await page.waitForFunction(() => globalThis.engine.folk.characters.avatarFor(globalThis.characterTestResidents[4]) === 'remote-player-test', null, { timeout: 25_000 })
  const assigned = await page.evaluate(() => globalThis.characterTestResidents.map(p => globalThis.engine.folk.characters.avatarFor(p)))
  check([...slugs, chef, 'remote-player-test'].every(slug => loads.filter(x => x === slug).length === 1), `near SF characters load each model once, a remote player's own too (${loads.join(', ')})`)
  // A person the street did not name as a resident still wears a roster skin (#1059), so no one near is voxel.
  check(assigned[0] === slugs[1] && assigned[1] === slugs[0] && slugs.includes(assigned[2]) && assigned[3] === chef && assigned[4] === 'remote-player-test',
    `the roster assigns distinct resident skins by seed, gives unnamed people one too, and selects specialist skins by role (${assigned.join(', ')})`)
  // A crowd larger than the renderer draws, out to 350 m (#1097): everyone wears a character, so no one may be drawn as
  // the voxel figure, at any distance or crowd count. The renderer draws the nearest it can and leaves the rest out.
  await page.evaluate(async (bytes) => {
    await globalThis.engine.avatar.loadFile(new File([new Uint8Array(bytes)], 'crowd-hero.chr'), { equip: true })
    const e = globalThis.engine, look = e.view()
    const crowd = []
    for (let i = 0; i < 180; i++) {
      // Rows of nine across the view, from 3 m to 350 m out; every other person walks.
      const ahead = 30 + Math.floor(i / 9) * Math.floor(i / 9) * 9.5, side = ((i % 9) - 4) * (8 + ahead * 0.08)
      const x = look.eye[0] + look.forward[0] * ahead + look.right[0] * side
      const z = look.eye[2] + look.forward[2] * ahead + look.right[2] * side
      crowd.push({ seed: 20000 + i, sfResident: true, at: [x, e.feet(x, z), z], yaw: e.pose.yaw + Math.PI, walking: i % 2 ? 1 : 0, pace: i % 2 ? 14 : 0 })
    }
    e.folk.from.push(() => crowd)
    globalThis.characterTestCrowd = crowd
  }, redChr)
  // The radius settles in a second or two (it grows at most 8 m a second).
  await page.waitForTimeout(2500)
  await waitFrames(page, 6)
  const crowd = await page.evaluate(() => {
    const e = globalThis.engine, chars = e.folk.characters, st = e.avatar.status()
    const eye = e.view().eye
    const scales = [], idle = [], walk = []
    // Only those drawn last frame: someone drawn early on and left out since keeps their last pose.
    const last = Math.max(...globalThis.characterTestCrowd.map((p) => chars.animOf(p.seed)?.seenFrame ?? -1))
    for (const p of globalThis.characterTestCrowd) {
      const a = chars.animOf(p.seed)
      if (!a || a.seenFrame !== last) continue
      // Read off the drawn model matrix: the length of its up column is the height it is drawn at.
      scales.push(Math.hypot(a.model[4], a.model[5], a.model[6]))
      const clip = a.asset.clips[a.activeClip]
      if (clip) (p.walking ? walk : idle).push(a.activeTime / clip.duration)
    }
    const dist = (p) => Math.hypot(p.at[0] - eye[0], p.at[1] - eye[1], p.at[2] - eye[2])
    return {
      drawn: e.folk.drawn, st: { drawn: st.drawnInstances, radius: st.drawRadius, farthest: st.farthestDrawn, nearestOut: st.nearestLeftOut, declined: st.declined },
      far: Math.max(...globalThis.characterTestCrowd.map(dist)), scales, idle, walk,
    }
  })
  const spread = (xs) => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length) }
  console.log(`  crowd: ${JSON.stringify(crowd.drawn)} ${JSON.stringify(crowd.st)} farthest placed ${crowd.far.toFixed(0)} cells`)
  check(crowd.drawn.boxes === 0 && crowd.drawn.people > 0,
    `no voxel body boxes are drawn in a crowd of 185 out to ${(crowd.far / 10).toFixed(0)} m (${crowd.drawn.boxes} boxes, ${crowd.drawn.people} drawn, ${crowd.drawn.hidden} left out)`)
  check(crowd.st.drawn >= 60 && crowd.st.drawn <= 96 && crowd.drawn.hidden > 0, `the renderer fills its budget and leaves the rest out (${crowd.st.drawn} skinned, ${crowd.drawn.hidden} not drawn)`)
  check(crowd.st.nearestOut < 0 || crowd.st.farthest < crowd.st.nearestOut,
    `the nearest are drawn first: farthest drawn ${(crowd.st.farthest / 10).toFixed(1)} m, nearest left out ${(crowd.st.nearestOut / 10).toFixed(1)} m`)
  // Heights from the spec: each person ±6% times each pack ±2%, so spread over at least ±3% and inside ±8.2%.
  const lo = Math.min(...crowd.scales), hi = Math.max(...crowd.scales)
  check(crowd.scales.length >= 60 && lo >= 0.918 && hi <= 1.082 && hi - lo >= 0.06 && spread(crowd.scales) > 0.015,
    `crowd heights vary (${crowd.scales.length} people, ${lo.toFixed(3)} to ${hi.toFixed(3)}, spread ${spread(crowd.scales).toFixed(3)})`)
  // Phases: a clip started at the same moment for everyone would put them all at one point of it (spread 0); evenly
  // spread phases give 0.29.
  check(crowd.idle.length >= 20 && crowd.walk.length >= 20 && spread(crowd.idle) > 0.15 && spread(crowd.walk) > 0.15,
    `standing and walking people are out of step (phase spread ${spread(crowd.idle).toFixed(2)} idle, ${spread(crowd.walk).toFixed(2)} walking)`)
  await page.evaluate(() => { const e = globalThis.engine; e.folk.from.splice(e.folk.from.length - 1, 1) })

  // People whose own character failed to load, with no roster to fall back on, are not drawn, and do not take the
  // budget from someone who can be: 90 of them at 15 to 20 m must not hide one NPC wearing the default at 40 m, even
  // though that default is loaded (an explicit avatar passes over the default).
  await page.evaluate(async () => {
    const e = globalThis.engine, look = e.view(), chars = e.folk.characters
    chars.setResidentRoster([])
    await chars.setNpcDefaultAvatar('/characters/resident-01-test.chr')
    const at = (ahead, side) => {
      const x = look.eye[0] + look.forward[0] * ahead + look.right[0] * side, z = look.eye[2] + look.forward[2] * ahead + look.right[2] * side
      return [x, e.feet(x, z), z]
    }
    const lost = []
    for (let i = 0; i < 90; i++) lost.push({ seed: 30000 + i, avatar: 'missing-test', at: at(150 + Math.floor(i / 10) * 6, ((i % 10) - 4.5) * 6), yaw: 0 })
    globalThis.characterTestLost = { lost, one: { seed: 30500, at: at(400, 0), yaw: 0 } }
    e.folk.from.push(() => [...lost, globalThis.characterTestLost.one])
  })
  // While the failing load is under way they count, so the radius closes in; it then grows back at 8 m a second.
  // Growth uses capped simulation time. Six wall seconds can be less than three
  // simulated seconds on a busy GPU. Wait for the 40 m subject to come into range.
  await waitFrames(page, 6) // let the new crowd replace the previous frame’s budget
  await page.waitForFunction(() => globalThis.engine.avatar.status().drawRadius > 400, null, { timeout: 30_000 })
  await waitFrames(page, 2)
  // Drawn now: their animation was stepped on frames after this point, not only before the failures were counted.
  const lost = await page.evaluate(async () => {
    const e = globalThis.engine, chars = e.folk.characters
    const before = chars.animOf(30500)?.seenFrame ?? -1
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
    const after = chars.animOf(30500)?.seenFrame ?? -1
    return { boxes: e.folk.drawn.boxes, hidden: e.folk.drawn.hidden, radius: e.avatar.status().drawRadius, drawnOne: after > before && before >= 0 }
  })
  check(lost.boxes === 0 && lost.hidden >= 90 && lost.drawnOne,
    `90 people whose character failed are left undrawn (${lost.hidden}, ${lost.boxes} boxes) without hiding one who wears the default at 40 m (drawn: ${lost.drawnOne}, radius ${(lost.radius / 10).toFixed(0)} m)`)
  // The same skin loaded later (dropped in by hand, say) is worn by them after all.
  const recovered = await page.evaluate(async (bytes) => {
    const e = globalThis.engine, chars = e.folk.characters
    await e.avatar.loadFile(new File([new Uint8Array(bytes)], 'missing-test.chr'), { equip: false })
    for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))
    const before = chars.animOf(30000)?.seenFrame ?? -1
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
    return { before, after: chars.animOf(30000)?.seenFrame ?? -1, wears: chars.avatarFor(globalThis.characterTestLost.lost[0]) }
  }, blueChr)
  check(recovered.wears === 'missing-test' && recovered.after > recovered.before && recovered.before >= 0,
    `a character that failed to load and then loaded is worn (${recovered.wears}, drawn frames ${recovered.before} -> ${recovered.after})`)
  await page.evaluate(async () => {
    const e = globalThis.engine
    e.folk.from.splice(e.folk.from.length - 1, 1)
    await e.folk.characters.setNpcDefaultAvatar(null)
  })
  // Release the crowd scene and its GPU resources before starting the
  // independent shared-world case on the same browser.
  await page.context().close()

  const proof = await blank()
  await checkCharacters(proof, url, check)
  await proof.context().close()

  // A world a server keeps goes on behind the menu, so its characters do too (#1135).
  const file = join(mkdtempSync(join(tmpdir(), 'engine-character-')), 'world.log')
  const server = await serve('/dev/null', ['--world', file])
  try {
    const shared = await (await browser.newContext({ viewport: { width: 640, height: 360 } })).newPage()
    shared.on('pageerror', e => failures.push(`shared world: ${e.message}`))
    await shared.addInitScript(() => localStorage.setItem('voxelwright.save',
      JSON.stringify({ v: 1, records: { intro: { at: 1, value: { state: 'completed' } } } })))
    await shared.goto(`${server.url}/city?fly=0&shared=1&intro=1&tier=desktop&scale=0.5&fire=0&people=0&rest=0`)
    await shared.waitForFunction(() => globalThis.engine?.avatar, null, { timeout: 90_000 })
    const solo = await shared.evaluate(async () => {
      const e = globalThis.engine
      await e.ensurePlayFeatures()
      return !e.intro && e.save.get('intro')?.state === 'completed' && e.phone.apps.some(app => app.id === 'garage')
    })
    check(solo, 'a shared world ignores a replay request, keeps completion and offers the solo-only Valet app')
    await standOnStreet(shared)
    await shared.evaluate(async (bytes) => {
      await globalThis.engine.avatar.loadFile(new File([new Uint8Array(bytes)], 'shared-hero.chr'), { equip: true })
    }, redChr)
    await shared.waitForFunction(() => globalThis.engine.avatar.status().drawnInstances === 1, null, { timeout: 15_000 })
    await shared.evaluate(() => { globalThis.engine.input.push({ name: 'settings', solid: true, text: true, still: true }) })
    const ran = []
    for (const ms of [0, 370, 260]) { await shared.waitForTimeout(ms); await waitFrames(shared, 4); ran.push(await shared.evaluate(() => globalThis.engine.avatar.status().activePlayerTime)) }
    check(new Set(ran).size > 1, `in a shared world the player's clip keeps running with Settings open (${ran.join(', ')} s)`)
  } finally {
    server.stop()
  }
  check(consoleErrors.length === 0, `zero console/WebGPU errors (${consoleErrors.length}${consoleErrors.length ? ': ' + consoleErrors.join('; ') : ''})`)
} catch (e) {
  failures.push(String(e.stack ?? e))
}
await finish('character-gpu')
