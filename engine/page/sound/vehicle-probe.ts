// Axis-aligned rays give an exact voxel face plane, even for a one-cell pane.
// Packet: seal, tunnel, then (seconds, amplitude, pan, cutoff Hz) per stable face.
export type Point = readonly [number, number, number]
export function vehicleProbe(kind: (x: number, y: number, z: number) => number) {
  const packet = new Float32Array(22)
  return (source: Point | null, eye: Point, yaw: number, carYaw: number, seal: number) => {
    packet.fill(0)
    if (!source) return packet
    packet[0] = seal
    const sx = source[0], sy = source[1], sz = source[2]
    const rightX = Math.cos(yaw), rightZ = Math.sin(yaw)
    const lateral = Math.abs(Math.cos(carYaw)) >= Math.abs(Math.sin(carYaw)) ? 0 : 2
    let sides = 0, roof = false, weakest = 0, hits = 0
    for (let ray = 0; ray < 5; ray++) {
      const axis = ray < 2 ? 0 : ray < 4 ? 2 : 1
      const step = ray % 2 === 0 ? 1 : -1
      let x = Math.floor(sx), y = Math.floor(sy), z = Math.floor(sz)
      for (let cell = 1; cell <= (axis === 1 ? 65 : 125); cell++) {
        if (axis === 0) x += step
        else if (axis === 1) y += step
        else z += step
        const material = kind(x, y, z) & 15
        if (!material) continue
        const hard = material === 7 || material === 11 || material === 12 || material === 2
        if (!hard && material !== 8 && material !== 9) break
        const plane = (axis === 0 ? x : axis === 1 ? y : z) + (step < 0 ? 1 : 0)
        // S' = S + 2 ((P-S) dot N) N. Ignore ears across the plane.
        if ((eye[axis] - plane) * step >= 0) break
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
        break
      }
    }
    if (hits > 4) packet[weakest + 1] = 0
    packet[1] = Number(roof && sides === 2)
    return packet
  }
}
