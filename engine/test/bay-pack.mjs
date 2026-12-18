// A Bay pack made up for a check (no tile of the real city in it): hilly ground at 6 to 7.5 m, roads, trees, and a grid of
// buildings, one in `tallEvery` of them a tower.
export function makeBayPack({ gx0, gz0, gstep, gw, tstep, tw, buildingsCount = 240, tallEvery = 12, extraVerts = 0 }) {
  const samples = tw * tw
  const nb = buildingsCount
  const vpb = 4 + extraVerts
  const nv = nb * vpb
  const nt = gstep === 10 ? 180 : 0
  const total = 64 + gw * gw * 2 + samples * 4 + nb * 24 + nv * 12 + nt * 16
  const buf = new ArrayBuffer(total)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)
  dv.setInt32(0, 0x31594142, true)
  dv.setInt32(16, gstep, true)
  dv.setInt32(20, gw, true)
  dv.setInt32(24, gx0, true)
  dv.setInt32(28, gz0, true)
  dv.setInt32(32, tstep, true)
  dv.setInt32(36, tw, true)
  dv.setInt32(40, gx0, true)
  dv.setInt32(44, gz0, true)
  dv.setInt32(48, nb, true)
  dv.setInt32(52, nv, true)
  dv.setInt32(56, nt, true)
  dv.setInt32(60, 0, true)

  let off = 64
  for (let i = 0; i < gw * gw; i++) dv.setInt16(off + i * 2, 60 + ((i * 7) % 16), true)
  off += gw * gw * 2
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 40) < 12 || (j % 40) < 12
      const h = isRoad ? 60 : (((i >> 4) + (j >> 4)) % 5 === 0 ? 480 : 220)
      dv.setInt16(off + idx * 2, h, true)
    }
  }
  off += samples * 2
  for (let j = 0; j < tw; j++) {
    for (let i = 0; i < tw; i++) {
      const idx = j * tw + i
      const isRoad = (i % 40) < 12 || (j % 40) < 12
      u8[off + idx] = isRoad ? 1 : 3
    }
  }
  off += samples
  u8.fill(24, off, off + samples)
  off += samples

  const span = (gw - 1) * gstep
  const gridN = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, nb))))
  const cellW = Math.floor(span / gridN)
  const bOff = off
  const vOff = off + nb * 24
  for (let bi = 0; bi < nb; bi++) {
    const gx = bi % gridN
    const gz = Math.floor(bi / gridN)
    const x0 = gx0 + gx * cellW + 20
    const z0 = gz0 + gz * cellW + 20
    const w = Math.max(40, cellW - 50)
    const first = bi * vpb
    dv.setInt32(bOff + bi * 24 + 0, first, true)
    dv.setInt32(bOff + bi * 24 + 4, vpb, true)
    dv.setInt32(bOff + bi * 24 + 8, 8 | (24 << 8), true)
    dv.setInt32(bOff + bi * 24 + 12, 9 | (20 << 8), true)
    const style = 32 | (32 << 8) | ((bi % tallEvery === 0) ? (1 << 19) : 0)
    dv.setInt32(bOff + bi * 24 + 16, style, true)
    dv.setInt32(bOff + bi * 24 + 20, 60, true)
    for (let k = 0; k < vpb; k++) {
      const vo = vOff + (first + k) * 12
      const cx = k === 0 ? x0 : k === 1 ? x0 + w : k === 2 ? x0 + w : x0
      const cz = k === 0 ? z0 : k === 1 ? z0 : k === 2 ? z0 + w : z0 + w
      dv.setInt32(vo + 0, cx, true)
      dv.setInt32(vo + 4, cz, true)
      dv.setInt32(vo + 8, k === vpb - 1 ? 7 : 3, true)
    }
  }
  off = vOff + nv * 12
  for (let ti = 0; ti < nt; ti++) {
    const tx = gx0 + ((ti * 137) % span)
    const tz = gz0 + ((ti * 293) % span)
    dv.setInt32(off + ti * 16 + 0, tx, true)
    dv.setInt32(off + ti * 16 + 4, tz, true)
    dv.setInt32(off + ti * 16 + 8, 130, true)
    dv.setInt32(off + ti * 16 + 12, 3, true)
  }
  return new Uint8Array(buf)
}
