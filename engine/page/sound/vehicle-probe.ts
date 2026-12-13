// Axis-aligned rays give an exact voxel face plane, even for a one-cell pane.
// Packet: seal, tunnel, then (seconds, amplitude, pan, cutoff Hz) per stable face.
export type Point = readonly [number, number, number]
/** Single-call Wasm axis raycast (`core.world_axis_hit`): returns `(material << 16) | cell`, or `0` if clear. */
export type AxisHitFn = (sx: number, sy: number, sz: number, axis: number, step: number, maxCells: number) => number

export function vehicleProbe(kind: (x: number, y: number, z: number) => number, axisHit?: AxisHitFn) {
  const packet = new Float32Array(22)
  return (source: Point | null, eye: Point, yaw: number, carYaw: number, seal: number) => {
    packet.fill(0)
    if (!source) return packet
    packet[0] = seal
    const sx = source[0], sy = source[1], sz = source[2]
    const x0 = Math.floor(sx), y0 = Math.floor(sy), z0 = Math.floor(sz)
    const rightX = Math.cos(yaw), rightZ = Math.sin(yaw)
    const lateral = Math.abs(Math.cos(carYaw)) >= Math.abs(Math.sin(carYaw)) ? 0 : 2
    let sides = 0, roof = false, weakest = 0, hits = 0
    for (let ray = 0; ray < 5; ray++) {
      const axis = ray < 2 ? 0 : ray < 4 ? 2 : 1
      const step = ray % 2 === 0 ? 1 : -1
      const maxCells = axis === 1 ? 65 : 125
      let cell = 0, material = 0
      let x = x0, y = y0, z = z0
      const hit = axisHit ? axisHit(x0, y0, z0, axis, step, maxCells) : -1
      if (hit >= 0) {
        if (!hit) continue
        cell = hit & 0xffff
        material = hit >>> 16
        if (axis === 0) x = x0 + step * cell
        else if (axis === 1) y = y0 + step * cell
        else z = z0 + step * cell
      } else {
        for (let c = 1; c <= maxCells; c++) {
          if (axis === 0) x += step
          else if (axis === 1) y += step
          else z += step
          const m = kind(x, y, z) & 15
          if (m) { cell = c; material = m; break }
        }
        if (!material) continue
      }
      const hard = material === 7 || material === 11 || material === 12 || material === 2
      if (!hard && material !== 8 && material !== 9) continue
      const plane = (axis === 0 ? x : axis === 1 ? y : z) + (step < 0 ? 1 : 0)
      // S' = S + 2 ((P-S) dot N) N. Ignore ears across the plane.
      if ((eye[axis] - plane) * step >= 0) continue
      const offset = 2 * (plane - source[axis])
      const dx = sx - eye[0] + (axis === 0 ? offset : 0)
      const dy = sy - eye[1] + (axis === 1 ? offset : 0)
      const dz = sz - eye[2] + (axis === 2 ? offset : 0)
      const cells = Math.hypot(dx, dy, dz)
      const p = 2 + ray * 4
      packet[p] = cells / 3430
      packet[p + 1] = (hard ? 0.42 : 0.27) / (1 + cells / 65)
      packet[p + 2] = (dx * rightX + dz * rightZ) / Math.max(1, cells)
      packet[p + 3] = hard ? 7200 : 2600
      if (axis === lateral && cell <= 100) sides++
      if (axis === 1) roof = true
      if (!hits || packet[p + 1] < packet[weakest + 1]) weakest = p
      hits++
    }
    if (hits > 4) packet[weakest + 1] = 0
    packet[1] = Number(roof && sides === 2)
    return packet
  }
}
