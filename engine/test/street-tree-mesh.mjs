// CPU geometry & mask-collapse regression tests for realistic PBR street-tree templates (#2647).
// Verifies curved/crossed botanical leaf-card canopies across all 5 broadleaf forms, distinct palmate fan
// & arched pinnate feather palm fronds, S-curved trunks with recursive 2-level branching, hill-proof
// recessed concrete sidewalk tree wells, scattered fallen well leaves, and zero icosphere fallbacks.
//
//   node --test engine/test/street-tree-mesh.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildStreetTreeAtlasData,
  TREE_ATLAS_COLS,
  TREE_ATLAS_GUTTER_FRAC,
  TREE_ATLAS_ROWS,
  TREE_ATLAS_TILE,
} from '../page/street-tree-atlas.ts'
import {
  collapseMeshByMask,
  lobeMesh,
  palmMesh,
  stemMesh,
  TREE_SUB_KIND,
  TRIANGLE_CAPS,
  VERTEX_WORDS,
  WELL_LEAF_TRI_CAP,
  wellLeafMesh,
} from '../page/street-tree-mesh.ts'

const lobes = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress']
const palms = ['fan', 'feather']
const builders = [
  ['lobe', lobeMesh, lobes],
  ['palm', palmMesh, palms],
  ['stem', stemMesh, [...lobes, ...palms]],
]
const stride = 3 * VERTEX_WORDS
const bytes = (mesh) => new Uint8Array(mesh.buffer, mesh.byteOffset, mesh.byteLength)
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = ([x, y, z], [u, v, w]) => [y * w - z * v, z * u - x * w, x * v - y * u]
const expectedLobeSubKind = {
  broadleaf: TREE_SUB_KIND.leafBroadleaf,
  plane: TREE_SUB_KIND.leafBroadleaf,
  ficus: TREE_SUB_KIND.leafFicus,
  gum: TREE_SUB_KIND.leafGum,
  cypress: TREE_SUB_KIND.leafCypress,
}

function checkGeometry(mesh, kind, form, lod) {
  assert.ok(mesh.length > 0 && mesh.length % stride === 0, `${kind} ${form} L${lod}: whole triangles`)
  assert.ok(
    mesh.length / stride <= TRIANGLE_CAPS[kind][lod],
    `${kind} ${form} L${lod}: ${mesh.length / stride} tris exceeds cap ${TRIANGLE_CAPS[kind][lod]}`,
  )
  assert.ok(mesh.every(Number.isFinite), `${kind} ${form} L${lod}: non-finite vertex word`)

  const groups = new Map()
  const subKinds = new Set()
  const branchTiers = new Set()
  let wellConcreteMinY = Infinity
  let wellConcreteMaxY = -Infinity
  let wellSoilMaxY = -Infinity

  for (let start = 0; start < mesh.length; start += stride) {
    const id = mesh[start + 7]
    const sk = mesh[start + 10]
    assert.ok(Number.isInteger(id) && id >= 0 && id < 32, 'valid clumpId')
    assert.ok(Number.isInteger(sk) && sk >= 0 && sk <= 8, 'valid subKind')
    subKinds.add(sk)
    if (!groups.has(id)) groups.set(id, [])

    const triVerts = []
    for (let i = start; i < start + stride; i += VERTEX_WORDS) {
      assert.equal(mesh[i + 7], id, 'uniform clumpId within triangle')
      assert.equal(mesh[i + 10], sk, 'uniform subKind within triangle')
      const p = [mesh[i], mesh[i + 1], mesh[i + 2]]
      const ao = mesh[i + 3]
      const n = [mesh[i + 4], mesh[i + 5], mesh[i + 6]]
      const u = mesh[i + 8]
      const v = mesh[i + 9]
      const aux = mesh[i + 11]

      assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-4, `${kind} ${form} L${lod}: unit normal`)
      assert.ok(ao >= 0 && ao <= 1, `${kind} ${form} L${lod}: ao in [0, 1]`)
      assert.ok(Number.isFinite(u) && Number.isFinite(v) && Number.isFinite(aux))

      if (kind === 'lobe') {
        assert.ok(dot(p, p) <= 1 + 1e-4, `${form} L${lod}: vertex inside unit sphere`)
        const expSub = lod === 2 ? TREE_SUB_KIND.leafBroadleaf : expectedLobeSubKind[form]
        assert.equal(sk, expSub, `${form} L${lod}: expected species leaf tile`)
        assert.ok(u >= -1e-5 && u <= 1 + 1e-5 && v >= -1e-5 && v <= 1 + 1e-5, 'lobe card UV in [0,1]')
        assert.ok(aux >= 0 && aux <= 1, 'card seed in [0,1]')
      } else if (kind === 'palm') {
        assert.equal(sk, TREE_SUB_KIND.leafPalm, `${form} L${lod}: palm leaf tile`)
        assert.ok(u >= -1e-5 && u <= 1 + 1e-5 && v >= -1e-5 && v <= 1 + 1e-5, 'palm UV in [0,1]')
      } else if (kind === 'stem') {
        assert.equal(id, 0, 'stem vertices carry clumpId 0')
        if (sk === TREE_SUB_KIND.bark) branchTiers.add(aux)
        if (sk === TREE_SUB_KIND.wellConcrete) {
          wellConcreteMinY = Math.min(wellConcreteMinY, p[1])
          wellConcreteMaxY = Math.max(wellConcreteMaxY, p[1])
        }
        if (sk === TREE_SUB_KIND.wellSoil) {
          wellSoilMaxY = Math.max(wellSoilMaxY, p[1])
        }
      }
      triVerts.push({ p, n, ao, u, v, sk, aux })
      groups.get(id).push({ p, n, ao, u, v, sk, aux })
    }

    const [a, b, c] = triVerts.map((tv) => tv.p)
    const face = cross(sub(b, a), sub(c, a))
    assert.ok(Math.hypot(...face) > 1e-6, `${kind} ${form} L${lod}: zero-area triangle`)
    if (kind === 'stem') {
      // Opaque stems & tree wells are back-face culled (`cullMode: 'back'`), so world-space outward normals must agree with CCW winding.
      // Bark tubes live in `(rBase, height, rBase)` template space (~1:18 aspect); evaluate world-space face & inverse-transpose normal.
      if (sk === TREE_SUB_KIND.bark) {
        const toW = (p) => [p[0], p[1] * 18, p[2]]
        const [wa, wb, wc] = [toW(a), toW(b), toW(c)]
        const faceW = cross(sub(wb, wa), sub(wc, wa))
        for (const tv of triVerts) {
          const nw = [tv.n[0], tv.n[1] / 18, tv.n[2]]
          assert.ok(dot(nw, faceW) > 0, `${kind} ${form} L${lod}: backward bark world winding (aux=${tv.aux})`)
        }
      } else {
        for (const tv of triVerts) {
          assert.ok(dot(tv.n, face) > 0, `${kind} ${form} L${lod}: backward tree-well winding (subKind=${tv.sk})`)
        }
      }
    }
  }

  if (kind !== 'stem' && lod === 0) {
    assert.equal(groups.size, 32, `${kind} ${form} L0 must populate all 32 clump IDs`)
  }

  const vertices = [...groups.values()].flat()
  if (kind === 'lobe') {
    const mean = (vs) => vs.reduce((s, v) => s + v.ao, 0) / vs.length
    const hiY = vertices.filter((v) => v.p[1] > 0.30)
    const loY = vertices.filter((v) => v.p[1] < -0.30)
    assert.ok(hiY.length > 0 && loY.length > 0, `${form} L${lod}: canopy spans vertically`)
    assert.ok(
      mean(hiY) > mean(loY) + 0.12,
      `${form} L${lod}: vertical AO gradient (${mean(hiY).toFixed(3)} vs ${mean(loY).toFixed(3)})`,
    )
    if (lod === 0) {
      const minAo = Math.min(...vertices.map((v) => v.ao))
      assert.ok(minAo >= 0.43, `${form} L0: lifted shadow AO floor avoids near-black undersides (${minAo.toFixed(3)})`)
      const outer = vertices.filter((v) => Math.hypot(...v.p) > 0.72)
      const inner = vertices.filter((v) => Math.hypot(...v.p) < 0.55)
      assert.ok(outer.length > 0 && inner.length > 0, `${form} L0: multi-depth interior/exterior leaf cards`)
      assert.ok(
        mean(outer) > mean(inner) + 0.04,
        `${form} L0: interior-to-exterior AO gradient (${mean(outer).toFixed(3)} vs ${mean(inner).toFixed(3)})`,
      )
      // Verify irregular tufted radial relief across the 32 clumps (breaks smooth spherical pom-pom silhouette).
      const clumpRadii = [...groups.values()].map((vs) => Math.max(...vs.map((v) => Math.hypot(...v.p))))
      const radialSpread = Math.max(...clumpRadii) - Math.min(...clumpRadii)
      assert.ok(radialSpread >= 0.14, `${form} L0: irregular tuft radial relief >= 0.14 (got ${radialSpread.toFixed(3)})`)
    }
    // Volumetric spherical crown normals: outer leaf cards face outward so crowns never flip dark.
    for (const v of vertices) {
      const r = Math.hypot(...v.p)
      if (r > 0.65) {
        assert.ok(dot(v.n, v.p) / r > 0.30, `${form} L${lod}: exterior card normal inverted (${(dot(v.n, v.p) / r).toFixed(3)})`)
      }
    }
  }

  if (kind === 'palm') {
    // Every palm frond clump stays rooted near the crownshaft origin (0, 0, 0).
    for (const [id, group] of groups) {
      const minR = Math.min(...group.map((v) => Math.hypot(...v.p)))
      assert.ok(minR < 0.20, `${form} L${lod} frond clump ${id} detached from crownshaft (minR=${minR.toFixed(3)})`)
    }
    if (lod === 0) {
      const ys = vertices.map((v) => v.p[1])
      assert.ok(Math.max(...ys) > 0.55 && Math.min(...ys) < -0.25, `${form} L0: lush multi-tier arched & drooping palm crown`)
    }
  }

  if (kind === 'stem') {
    const isPalm = form === 'fan' || form === 'feather'
    assert.ok(subKinds.has(TREE_SUB_KIND.bark), `${form} L${lod}: stem includes bark`)
    assert.ok(branchTiers.has(0), `${form} L${lod}: stem includes trunk tier 0`)
    if (lod === 0 || lod === 1) {
      assert.ok(subKinds.has(TREE_SUB_KIND.wellConcrete), `${form} L${lod}: includes recessed concrete tree well`)
      assert.ok(subKinds.has(TREE_SUB_KIND.wellSoil), `${form} L${lod}: includes recessed tree-well soil pan`)
      assert.ok(wellConcreteMinY <= -3.5, `${form} L${lod}: tree well retaining skirt anchors deeply into steep 25% SF hills (minY=${wellConcreteMinY})`)
      assert.ok(wellSoilMaxY >= 2.18, `${form} L${lod}: soil pan sits cleanly above sloped sidewalk plane (maxY=${wellSoilMaxY})`)
      assert.ok(wellConcreteMaxY > wellSoilMaxY + 0.35, `${form} L${lod}: concrete curb stands proud around recessed soil`)
    }
    if (!isPalm && lod === 0) {
      assert.ok(branchTiers.has(1), `${form} L0: includes primary boughs (tier 1)`)
      assert.ok(branchTiers.has(2), `${form} L0: includes recursive secondary branches/twigs (tier 2)`)
      // Regression guards: genuine S-curve trunk bend, pronounced root flare, and lower visible 3D scaffold boughs (y0 <= 0.48).
      const trunkVerts = vertices.filter((v) => v.sk === TREE_SUB_KIND.bark && v.aux === 0)
      const maxTrunkBendX = Math.max(...trunkVerts.map((v) => Math.abs(v.p[0])))
      const maxRootFlareR = Math.max(...trunkVerts.filter((v) => v.p[1] <= 0.08).map((v) => Math.hypot(v.p[0], v.p[2])))
      const minBoughY = Math.min(...vertices.filter((v) => v.sk === TREE_SUB_KIND.bark && v.aux === 1).map((v) => v.p[1]))
      assert.ok(maxTrunkBendX >= 0.45, `${form} L0: trunk must show genuine organic S-curve (max |x|=${maxTrunkBendX.toFixed(2)})`)
      assert.ok(maxRootFlareR >= 1.40, `${form} L0: trunk must include pronounced root flare (maxR=${maxRootFlareR.toFixed(2)})`)
      assert.ok(minBoughY <= 0.48, `${form} L0: primary scaffold boughs must fork visibly below canopy collar (minY=${minBoughY.toFixed(2)})`)
    } else if (!isPalm && lod === 1) {
      assert.ok(branchTiers.has(1), `${form} L1: includes primary boughs (tier 1)`)
    } else if (isPalm && lod !== 2) {
      assert.equal(branchTiers.has(1), false, `${form} L${lod}: palm trunks carry no side branches`)
      assert.equal(branchTiers.has(2), false, `${form} L${lod}: palm trunks carry no secondary twigs`)
    }
  }
}

// Compare exact bytes to an independent selection of source triangles.
function checkMasks(mesh) {
  const triangles = Array.from({ length: mesh.length / stride }, (_, i) => mesh.subarray(i * stride, (i + 1) * stride))
  function check(mask) {
    const kept = triangles.filter((t) => mask & (1 << t[7]))
    const out = collapseMeshByMask(mesh, mask)
    assert.equal(out.length, kept.length * stride)
    for (let i = 0; i < kept.length; i++) {
      assert.deepEqual(bytes(out.subarray(i * stride, (i + 1) * stride)), bytes(kept[i]))
    }
    return kept.length
  }
  assert.equal(check(0), 0)
  let mask = 0xffffffff
  let previous = check(mask)
  for (const id of new Set(triangles.map((t) => t[7]))) {
    mask &= ~(1 << id)
    const count = check(mask)
    assert.ok(count < previous)
    previous = count
  }
  assert.equal(previous, 0)
  for (const bits of [0x80000000, 0x7fffffff, 0x55555555, 0xaaaaaaaa, 0xf20004c1]) check(bits)
}

for (const [kind, build, forms] of builders) {
  for (const form of forms) {
    test(`${kind} ${form} at all three levels`, () => {
      for (const lod of [0, 1, 2]) {
        const mesh = build(form, lod)
        checkGeometry(mesh, kind, form, lod)
        if (kind !== 'stem') checkMasks(mesh)
        assert.deepEqual(bytes(mesh), bytes(build(form, lod)))
      }
    })
  }
}

test('all 5 broadleaf forms and both palm forms produce distinct L0 species silhouettes', () => {
  const lobeKeys = new Set(lobes.map((f) => Buffer.from(bytes(lobeMesh(f, 0))).toString('base64')))
  assert.equal(lobeKeys.size, 5, 'broadleaf, plane, ficus, gum, and cypress each have distinct L0 canopy cards')

  const fanBytes = Buffer.from(bytes(palmMesh('fan', 0))).toString('base64')
  const featherBytes = Buffer.from(bytes(palmMesh('feather', 0))).toString('base64')
  assert.notEqual(fanBytes, featherBytes, 'palmate fan and pinnate feather palms have distinct L0 frond geometry')
})

test('wellLeafMesh emits alpha-clipped scattered fallen leaves cleanly above recessed soil', () => {
  const mesh = wellLeafMesh()
  assert.ok(mesh.length > 0 && mesh.length % stride === 0)
  const tris = mesh.length / stride
  assert.ok(tris >= 16 && tris <= WELL_LEAF_TRI_CAP, `expected 16..${WELL_LEAF_TRI_CAP} fallen leaf tris, got ${tris}`)
  assert.ok(mesh.every(Number.isFinite))
  for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
    assert.ok(mesh[i + 1] > 2.23 && mesh[i + 1] < 2.35, `fallen leaf sits cleanly on top of raised soil pan (y=${mesh[i + 1]})`)
    assert.ok(mesh[i + 5] > 0.90, 'fallen leaf normal points skyward')
    assert.equal(mesh[i + 7], 0)
    assert.ok(mesh[i + 8] >= 0 && mesh[i + 8] <= 1 && mesh[i + 9] >= 0 && mesh[i + 9] <= 1)
    assert.equal(mesh[i + 10], TREE_SUB_KIND.wellLeaf)
  }
  assert.deepEqual(bytes(mesh), bytes(wellLeafMesh()))
})

test('shared PBR templates fit static mesh budgets with zero icosphere legacy layout', () => {
  assert.equal(VERTEX_WORDS, 12)
  assert.deepEqual(TRIANGLE_CAPS, { lobe: [280, 108, 36], palm: [288, 120, 44], stem: [360, 128, 36] })
  assert.ok(lobeMesh('broadleaf', 0).length / stride >= 240, 'L0 broadleaf canopy packs >= 60 cupped fine-leaf cards')
  for (const [levels, maxBytes, maxUnique] of [[[0, 1, 2], 700_000, 22], [[0, 2], 500_000, 15]]) {
    const unique = new Map()
    for (const [, build, forms] of builders) {
      for (const form of forms) {
        for (const lod of levels) {
          const mesh = build(form, lod)
          unique.set(Buffer.from(bytes(mesh)).toString('base64'), mesh.byteLength)
        }
      }
    }
    const wl = wellLeafMesh()
    unique.set(Buffer.from(bytes(wl)).toString('base64'), wl.byteLength)
    assert.ok(unique.size <= maxUnique, `unique templates ${unique.size} > ${maxUnique}`)
    const totalBytes = [...unique.values()].reduce((a, b) => a + b, 0)
    assert.ok(totalBytes <= maxBytes, `unique template bytes ${totalBytes} > ${maxBytes}`)
  }
})

test('palmMesh insets frond UVs inside tile interior so outer frond tips sample transparent margin on fan and feather', () => {
  const atlases = [buildStreetTreeAtlasData(512), buildStreetTreeAtlasData(256)]
  for (const form of palms) {
    for (const lod of [0, 1, 2]) {
      const mesh = palmMesh(form, lod)
      let maxV = -Infinity
      for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
        const u = mesh[i + 8], v = mesh[i + 9]
        assert.ok(u >= 0.05 && u <= 0.95, `${form} L${lod}: palm U=${u.toFixed(3)} must stay inset within [0.05, 0.95]`)
        assert.ok(v >= 0.04 && v <= 0.97, `${form} L${lod}: palm V=${v.toFixed(3)} must stay inset within [0.04, 0.97]`)
        if (v > maxV) maxV = v
      }
      // Every outer tip vertex (v at the frond's outer edge) must land inside Tile 4's transparent margin across mips 0..2.
      for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
        const u = mesh[i + 8], v = mesh[i + 9]
        if (v < maxV - 0.015) continue
        for (const atlas of atlases) {
          for (let m = 0; m <= 2; m++) {
            const mip = atlas.mips[m]
            const tw = mip.width / TREE_ATLAS_COLS
            const th = mip.height / TREE_ATLAS_ROWS
            const x0 = (TREE_ATLAS_TILE.palm & 3) * tw
            const y0 = (TREE_ATLAS_TILE.palm >> 2) * th
            const gx = Math.floor(tw * TREE_ATLAS_GUTTER_FRAC)
            const gy = Math.floor(th * TREE_ATLAS_GUTTER_FRAC)
            const lx = Math.min(tw - 1, Math.max(0, Math.floor(gx + u * (tw - 2 * gx))))
            const ly = Math.min(th - 1, Math.max(0, Math.floor(gy + v * (th - 2 * gy))))
            const alpha = mip.albedo[((y0 + ly) * mip.width + (x0 + lx)) * 4 + 3]
            assert.equal(
              alpha,
              0,
              `${form} L${lod} size=${atlas.size} mip=${m}: outer tip UV (${u.toFixed(3)},${v.toFixed(3)}) hit opaque texel alpha=${alpha} at (${lx},${ly})`,
            )
          }
        }
      }
    }
  }
})
