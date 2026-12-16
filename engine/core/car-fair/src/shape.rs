//! Optional single Jacobi step in the posed frame. Keep the input positions
//! immutable during the solve, including the opposite side of the car.
use super::*;

fn cross(a: D, b: D) -> D {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn length(v: D) -> f64 {
    dot(v, v).sqrt()
}

// Limit motion by the shortest incident altitude. Even if all corners move
// against each other the sum of the first-order area changes is <= 9%.
// Pin UV borders (unclosed one-ring), slivers, class changes and creases
// measured both on the actual faces and in the source normals.
fn limits(points: &[V], normals: &[V], rings: &Rings, indices: &[u32], class: &[u8]) -> Vec<f64> {
    let mut cap = vec![0.0195_f64; points.len()]; // <0.5 mm even after rounding length to cells
    let mut faces = vec![0_u32; points.len()];
    let cos = 10_f64.to_radians().cos();
    for tri in indices.as_chunks::<3>().0 {
        let [a, b, c] = tri.map(|id| wide(points[id as usize]));
        let ab = sub(b, a);
        let ac = sub(c, a);
        let f = cross(ab, ac);
        let area = length(f);
        let longest = length(ab).max(length(ac)).max(length(sub(c, b)));
        for &id in tri {
            let i = id as usize;
            faces[i] += 1;
            if area < 1e-8 || dot(f, wide(normals[i])) < area * cos {
                cap[i] = 0.;
            } else {
                cap[i] = cap[i].min(0.03 * area / longest);
            }
        }
    }
    for i in 0..points.len() {
        let ring = rings.at(i);
        if ring.len() < 4
            || ring.len() != faces[i] as usize
            || class[i] == SKIP
            || ring.iter().any(|&j| {
                let j = j as usize;
                class[i] != class[j] || dot(wide(normals[i]), wide(normals[j])) < cos
            })
        {
            cap[i] = 0.;
        }
    }
    cap
}

// Nearest smooth support in a half-cell ball on the other side. The
// distance cutoff excludes unrelated trim and unsupported overhangs.
// Reject a distant plane even when the projected sample is nearby.
struct Mirror {
    origin: D,
    nx: usize,
    ny: usize,
    start: Vec<u32>,
    ids: Vec<u32>,
}
impl Mirror {
    fn index(&self, p: D) -> usize {
        let [x, y, z] = sub(p, self.origin).map(|x| (2. * x).floor() as usize + 1);
        (z * self.ny + y) * self.nx + x
    }
    fn new(points: &[V], cap: &[f64], mid: f64) -> Self {
        // Local repairs can extend past the original box. Include the
        // reflected queries as well as all input vertices in the padded grid.
        let mut origin = [0.; 3];
        let mut max = [0.; 3];
        for &p in points {
            for (k, x) in wide(p).into_iter().enumerate() {
                origin[k] = f64::min(origin[k], x);
                max[k] = f64::max(max[k], x);
            }
        }
        max[2] = max[2].max(2. * mid - origin[2]);
        origin[2] = origin[2].min(2. * mid - max[2]);
        let [nx, ny, nz] = sub(max, origin).map(|x| (2. * x).ceil() as usize + 3);
        let size = nx
            .checked_mul(ny)
            .and_then(|n| n.checked_mul(nz))
            .filter(|&n| n <= 80_000_000)
            .expect("position fairing grid too large");
        let mut m = Self {
            origin,
            nx,
            ny,
            start: vec![0; size + 1],
            ids: Vec::new(),
        };
        for (i, &p) in points.iter().enumerate() {
            if cap[i] > 0. {
                let j = m.index(wide(p));
                m.start[j] += 1;
            }
        }
        let mut n = 0;
        for j in &mut m.start {
            n += *j;
            *j = n;
        }
        m.ids.resize(n as usize, 0);
        for (i, &p) in points.iter().enumerate() {
            if cap[i] > 0. {
                let j = m.index(wide(p));
                m.start[j] -= 1;
                m.ids[m.start[j] as usize] = i as u32;
            }
        }
        m
    }
    fn correction(
        &self,
        p: D,
        g: D,
        points: &[V],
        normals: &[V],
        classes: &[u8],
        class: u8,
    ) -> f64 {
        let mut best = 0.25;
        let mut delta = 0.;
        let start = self.index(p) - (self.ny + 1) * self.nx - 1;
        for z in 0..3 {
            for y in 0..3 {
                let id = start + (z * self.ny + y) * self.nx;
                for &j in &self.ids[self.start[id] as usize..self.start[id + 3] as usize] {
                    let j = j as usize;
                    let e = sub(wide(points[j]), p);
                    let d = dot(e, e);
                    if d >= best {
                        continue;
                    }
                    best = d;
                    let h = wide(normals[j]);
                    let distance = dot(e, h);
                    delta = if classes[j] == class && dot(g, h) > 0.995 && distance.abs() < 0.12 {
                        distance
                    } else {
                        0.
                    };
                }
            }
        }
        delta
    }
}

pub(super) fn fair(
    points: &mut [V],
    normals: &[V],
    rings: &Rings,
    indices: &[u32],
    class: &[u8],
    mid: f64,
    workers: usize,
) {
    let cap = limits(points, normals, rings, indices, class);
    let mirror = Mirror::new(points, &cap, mid);
    let mut next = points.to_vec();
    parallel(&mut next, workers, |i| {
        if cap[i] == 0. {
            return points[i];
        }
        let mut p = wide(points[i]);
        let g = wide(normals[i]);
        let mut wsum = 0.;
        let mut sum = 0.;
        for &j in rings.at(i) {
            let j = j as usize;
            let e = sub(wide(points[j]), p);
            let h = wide(normals[j]);
            let w = ((dot(g, h) - 1.) * 160. - dot(e, e) * 2.).exp();
            // Average endpoint normals give zero residual on a circular arc.
            sum += 0.5 * w * (dot(e, g) + dot(e, h));
            wsum += w;
        }
        let mut delta = 0.5 * sum / wsum.max(1.);
        if (p[2] - mid).abs() > 1. {
            let q = [p[0], p[1], 2. * mid - p[2]];
            let h = [g[0], g[1], -g[2]];
            delta += 0.2 * mirror.correction(q, h, points, normals, class, class[i]);
        }
        add_scaled(&mut p, g, delta.clamp(-cap[i], cap[i]));
        p.map(|x| x as f32)
    });
    points.copy_from_slice(&next);
}

#[test]
fn mirror_covers_patches_beyond_both_sides() {
    let points = [[-1., -2., -0.25], [-1., -2., 5.25]];
    let m = Mirror::new(&points, &[1., 1.], 2.);
    let normals = [[0., 0., 1.]; 2];
    for p in points {
        let q = [p[0] as f64, p[1] as f64, 4. - p[2] as f64];
        assert_eq!(
            m.correction(q, [0., 0., 1.], &points, &normals, &[1, 1], 1),
            0.
        );
    }
}
