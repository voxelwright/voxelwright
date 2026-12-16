// Uncut bodies arrive split at UV seams. Weld positions at 1e-6 source units,
// weighting each normal by the number of incident corners, as in reduce_fast.py.
import { availableParallelism } from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { MeshoptSimplifier as S } from 'meshoptimizer'

function weld(pos, idx, nrm) {
  const nv = pos.length / 3, remap = new Uint32Array(nv)
  const mask = 2 ** Math.ceil(Math.log2(nv * 2)) - 1
  const table = new Uint32Array(mask + 1)
  const key = new Int32Array(pos.length)
  for (let i = 0; i < pos.length; ++i) {
    const q = Math.round(pos[i] * 1e6)
    if (q !== (q | 0)) throw new Error('position outside weld grid')
    key[i] = q
  }
  for (let i = 0; i < nv; ++i) {
    const x = key[3 * i], y = key[3 * i + 1], z = key[3 * i + 2]
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
    while (table[h]) {
      const j = (table[h] - 1) * 3
      if (x === key[j] && y === key[j + 1] && z === key[j + 2]) break
      h = (h + 1) & mask
    }
    table[h] ||= i + 1
    remap[i] = table[h] - 1
  }
  const counts = new Uint32Array(nv)
  for (let i = 0; i < idx.length; ++i) {
    if (idx[i] >= nv) throw new Error('vertex index outside position array')
    ++counts[idx[i]]
    idx[i] = remap[idx[i]]
  }
  for (let i = 0; i < nv; ++i) {
    const k = remap[i]
    for (let j = 0; j < 3; ++j) nrm[k * 3 + j] = nrm[i * 3 + j] * counts[i] + (k === i ? 0 : nrm[k * 3 + j])
  }
  for (let i = 0; i < nrm.length; i += 3) {
    const d = Math.sqrt(nrm[i] ** 2 + nrm[i + 1] ** 2 + nrm[i + 2] ** 2) || 1
    nrm[i] /= d; nrm[i + 1] /= d; nrm[i + 2] /= d
  }
}

// Group faces spatially. Every vertex used in two tiles is fixed in BOTH,
// even if the tiles meet at a single vertex. The global quadric pass
// that follows can collapse these boundaries like any other edge.
export async function simplifyTiles(pos, idx, nrm, target, weight) {
  weld(pos, idx, nrm)
  const nv = pos.length / 3
  // Fixed partitions across hosts. A slower host just runs fewer at once.
  const nz = Math.max(1, Math.min(3, Math.floor(Math.sqrt(idx.length / 1200000))))
  const nx = 2 * nz
  const tile = new Uint8Array(idx.length / 3), counts = new Uint32Array(nx * nz)
  const owner = new Int8Array(nv).fill(-1)
  let xmin = Infinity, xmax = -Infinity, zmin = Infinity, zmax = -Infinity
  for (let i = 0; i < pos.length; i += 3) {
    xmin = Math.min(xmin, pos[i]); xmax = Math.max(xmax, pos[i])
    zmin = Math.min(zmin, pos[i + 2]); zmax = Math.max(zmax, pos[i + 2])
  }
  const dx = nx / (xmax - xmin || 1), dz = nz / (zmax - zmin || 1)
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3
    const x = (pos[a] + pos[b] + pos[c]) / 3, z = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3
    const t = Math.min(nx - 1, Math.floor((x - xmin) * dx)) + nx * Math.min(nz - 1, Math.floor((z - zmin) * dz))
    tile[i / 3] = t
    counts[t] += 3
    for (let j = i; j < i + 3; ++j) {
      const v = idx[j]
      if (owner[v] === -1) owner[v] = t
      else if (owner[v] !== t) owner[v] = -2
    }
  }
  const groups = Array.from(counts, n => new Uint32Array(n))
  counts.fill(0)
  for (let i = 0; i < idx.length; i += 3) {
    const t = tile[i / 3], g = groups[t], k = counts[t]
    g[k] = idx[i]; g[k + 1] = idx[i + 1]; g[k + 2] = idx[i + 2]
    counts[t] += 3
  }
  function share(a) {
    const b = new a.constructor(new SharedArrayBuffer(a.byteLength))
    b.set(a)
    return b
  }
  const data = { pos: share(pos), nrm: share(nrm), owner: share(owner), weight }
  const run = g => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { ...data, g, target: Math.ceil(target * g.length / idx.length) }, transferList: [g.buffer]
    })
    worker.once('error', reject)
    worker.once('message', resolve)
    worker.once('exit', code => reject(new Error('meshoptimizer worker exited without a result, code ' + code)))
  })
  const parts = [], limit = availableParallelism()
  for (let i = 0; i < groups.length; i += limit) {
    const batch = groups.slice(i, i + limit).filter(g => g.length)
    parts.push(...await Promise.all(batch.map(run)))
  }
  let n = 0
  for (const part of parts) {
    for (let i = 0; i < part.g.length; ++i) {
      const v = part.g[i], k = part.original[v]
      if (owner[k] !== -2) {
        pos[3 * k] = part.p[3 * v]; pos[3 * k + 1] = part.p[3 * v + 1]; pos[3 * k + 2] = part.p[3 * v + 2]
      }
      idx[n++] = k
    }
  }
  return [n, null]
}

if (!isMainThread && import.meta.main) {
  await S.ready
  const { g, pos, nrm, owner, target, weight } = workerData
  const remap = new Uint32Array(owner.length), original = new Uint32Array(g.length)
  let nv = 0
  for (let i = 0; i < g.length; ++i) {
    const v = g[i]
    if (!remap[v]) {
      original[nv] = v
      remap[v] = ++nv
    }
    g[i] = remap[v] - 1
  }
  const p = new Float32Array(3 * nv), a = new Float32Array(3 * nv), lock = new Uint8Array(nv)
  for (let i = 0; i < nv; ++i) {
    const k = original[i]
    lock[i] = owner[k] === -2 ? 1 : 0
    for (let j = 0; j < 3; ++j) {
      p[i * 3 + j] = pos[k * 3 + j]
      a[i * 3 + j] = nrm[k * 3 + j]
    }
  }
  const [n] = S.simplifyWithUpdate(g, p, 3, a, 3, [weight, weight, weight], lock, target * 3, 1, [])
  parentPort.postMessage({ g: g.subarray(0, n), original, p }, [g.buffer, original.buffer, p.buffer])
}
