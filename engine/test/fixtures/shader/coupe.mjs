import { writePng } from '../../../sf/detail.mjs'
import { packHusk } from '../../../sf/husk-pack.mjs'

// A synthetic coupe. Constant face UVs select paint, windows, trim and rims
// from one atlas, so every pixel is either fully painted or fully protected.
export function coupe(metallic = 0) {
  const positions = [], normals = [], uvs = [], indices = []
  const quad = (a, b, c, d, swatch) => {
    const i = positions.length / 3
    const [x,y,z] = b.map((v,k) => v - a[k]), [u,v,w] = c.map((r,k) => r - a[k])
    const n = [y*w-z*v, z*u-x*w, x*v-y*u]
    for (const p of [a,b,c,d]) {
      positions.push(...p)
      normals.push(...n.map(r => r / Math.hypot(...n)))
      uvs.push((swatch + 0.5) / 4, 0.5)
    }
    indices.push(i,i+1,i+2, i,i+2,i+3)
  }
  // Cross-sections from rocker to roof, x forward.
  const ring = (l,r,y,z) => [[l,y,z],[r,y,z],[r,y,-z],[l,y,-z]]
  const belt = (bottom, top, swatch) => {
    for (let i = 0; i < 4; i++) quad(bottom[i], bottom[(i+1)%4], top[(i+1)%4], top[i], swatch)
  }
  const base = ring(-2.17,2.19,.17,.86), sill = ring(-2.29,2.27,.29,.93)
  const waist = ring(-2.3,2.3,.72,.95), deck = ring(-2.18,2.07,.88,.86)
  const windows = ring(-1.83,1.08,.89,.82), roof = ring(-1.05,.31,1.4,.66)
  belt(base, sill, 2); belt(sill, waist, 0); belt(waist, deck, 0)
  belt(deck, windows, 0); belt(windows, roof, 1); quad(...roof, 0)
  const wheels = {}
  for (const side of [1,-1]) {
    const z = .83 * side
    quad([-.51,.88,z],[-.40,.88,z],[-.40,1.4,.67*side],[-.51,1.4,.67*side],2)
    for (const x of [1.43,-1.43]) {
      wheels[(x > 0 ? 'front_' : 'rear_') + (side > 0 ? 'right' : 'left')] = {
        arch_centre_mm: [x*1000,360], arch_radius_mm: 400, radius_mm: { default: 360 },
        width_mm: { default: 230 }, default_centre_y_mm: 360, default_outer_face_outboard_mm: 970,
      }
      const p = (i,r) => [x + r*Math.cos(i*Math.PI/12), .36 + r*Math.sin(i*Math.PI/12), .98*side]
      for (let i = 0; i < 24; i++) {
        for (const [r,s,k] of [[.36,.245,2],[.245,.215,3],[.215,.06,i%3 ? 2 : 3],[.06,0,3]]) {
          quad(p(i,r),p(i+1,r),p(i+1,s),p(i,s),k)
        }
      }
    }
  }
  const atlas = values => writePng(4,1,Uint8Array.from(values.flat()))
  return packHusk([{ name: 'outside', positions: Float32Array.from(positions), normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), roughness: .45,
    basePng: atlas([[200,63,21,255],[44,72,98,255],[32,31,36,255],[200,210,221,255]]),
    materialPng: atlas([[255,90,metallic,255],[0,50,0,255],[0,190,0,255],[0,77,0,255]]),
  }], { car_length_mm: 4600, wheels: { wheels } })
}
