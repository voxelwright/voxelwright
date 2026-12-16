//! Offline normal-map transfer between two UV-identical LODs. The renderer
//! interpolates the nine frame components without re-orthogonalizing them.
//! Recover the surface direction on the full mesh, then solve the inverse
//! frame on the smaller mesh. Keep folds and unrelated UV islands separate.
use std::cell::RefCell;

type Triple = [f64; 3];
type Pixel = [f32; 3];

fn dot(a: Triple, b: Triple) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: Triple, b: Triple) -> Triple {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn normalized(v: Triple) -> Option<Triple> {
    let l = dot(v, v).sqrt();
    (l > 1e-9).then(|| v.map(|x| x / l))
}
fn narrow(v: Triple) -> Pixel {
    v.map(|x| x as f32)
}
fn wide(v: Pixel) -> Triple {
    v.map(f64::from)
}

#[derive(Default)]
struct Mesh {
    vertex: Vec<[f32; 9]>,
    frame: Vec<[f32; 9]>,
    index: Vec<[u32; 3]>,
    charts: Vec<i32>,
}

impl Mesh {
    fn resize(&mut self, n: usize, triangles: usize) {
        self.vertex.resize(n, [0.; 9]);
        self.frame.resize(n, [0.; 9]);
        self.index.resize(triangles, [0; 3]);
        self.charts.resize(n, -1);
    }
    fn valid(&self) -> bool {
        self.index
            .iter()
            .flatten()
            .all(|&i| (i as usize) < self.vertex.len())
            && self
                .vertex
                .iter()
                .flatten()
                .chain(self.frame.iter().flatten())
                .all(|v| v.is_finite())
    }
    fn face_normal(&self, [a, b, c]: [usize; 3]) -> Triple {
        let edge =
            |v: usize| std::array::from_fn(|i| self.vertex[v][i] as f64 - self.vertex[a][i] as f64);
        normalized(cross(edge(b), edge(c))).unwrap_or_default()
    }
    fn basis(&self, [a, b, c]: [usize; 3], w: Triple) -> [Triple; 3] {
        std::array::from_fn(|j| {
            std::array::from_fn(|k| {
                let p = j * 3 + k;
                self.frame[a][p] as f64 * w[0]
                    + self.frame[b][p] as f64 * w[1]
                    + self.frame[c][p] as f64 * w[2]
            })
        })
    }
    fn raster(&self, w: usize, h: usize, mut visit: impl FnMut(usize, [usize; 3], Triple, usize)) {
        for (face, tri) in self.index.iter().enumerate() {
            let ids = tri.map(|i| i as usize);
            let [[ax, ay], [bx, by], [cx, cy]] = ids.map(|i| {
                let v = self.vertex[i];
                [v[6] as f64 * w as f64 - 0.5, v[7] as f64 * h as f64 - 0.5]
            });
            let det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
            if det.abs() < 1e-9 {
                continue;
            }
            let left = ax.min(bx).min(cx).ceil() as usize;
            let right = (ax.max(bx).max(cx).floor() + 1.) as usize;
            let top = ay.min(by).min(cy).ceil() as usize;
            let bottom = (ay.max(by).max(cy).floor() + 1.) as usize;
            for y in top..bottom.min(h) {
                let dy = y as f64 - ay;
                for x in left..right.min(w) {
                    let dx = x as f64 - ax;
                    let b = (dx * (cy - ay) - (cx - ax) * dy) / det;
                    let c = ((bx - ax) * dy - dx * (by - ay)) / det;
                    let a = 1. - b - c;
                    if a >= -1e-6 && b >= -1e-6 && c >= -1e-6 {
                        visit(y * w + x, ids, [a, b, c], face);
                    }
                }
            }
        }
    }
}

// A deterministic row-major multi-source flood. The first step reads only
// the original seeds. Following steps visit only the newly reached texels.
fn spread(w: usize, seeds: &[u8], limit: usize, mut extend: impl FnMut(usize, usize) -> bool) {
    let size = seeds.len();
    let mut current = Vec::new();
    let mut next = Vec::new();
    for step in 0..limit {
        let mut push = |t: usize| {
            let x = t % w;
            for n in [
                if x > 0 { t - 1 } else { size },
                if x + 1 < w { t + 1 } else { size },
                t.wrapping_sub(w),
                t + w,
            ] {
                if n < size && extend(n, t) {
                    next.push(n as u32);
                }
            }
        };
        if step == 0 {
            for (t, &seed) in seeds.iter().enumerate() {
                if seed != 0 {
                    push(t);
                }
            }
        } else {
            for &t in &current {
                push(t as usize);
            }
        }
        if next.is_empty() {
            break;
        }
        std::mem::swap(&mut next, &mut current);
        next.clear();
    }
}

#[derive(Default)]
struct Map {
    width: usize,
    height: usize,
    full: Mesh,
    near: Mesh,
    normals: Vec<Pixel>,
    surface: Vec<Pixel>,
    owner: Vec<i32>,
}

impl Map {
    fn project(&mut self) {
        self.surface.fill([0.; 3]);
        self.owner.fill(-1);
        self.full
            .raster(self.width, self.height, |t, ids, weights, _| {
                let f = self.full.basis(ids, weights);
                let m = wide(self.normals[t]);
                let xyz = std::array::from_fn(|i| m[0] * f[0][i] + m[1] * f[1][i] + m[2] * f[2][i]);
                let Some(unit) = normalized(xyz) else { return };
                let old = self.surface[t];
                self.surface[t] = if old == [0.; 3] || dot(wide(old), unit) > 0.99 {
                    narrow(unit)
                } else {
                    [f32::NAN; 3]
                };
                let chart = self.full.charts[ids[0]];
                let owner = &mut self.owner[t];
                *owner = if *owner == -1 || *owner == chart {
                    chart
                } else {
                    -2
                };
            });
    }
    fn carry(&mut self) {
        let w = self.width;
        let h = self.height;
        let size = w * h;
        let mut drawn = vec![0u8; size];
        let mut wants = vec![-1; size];
        let chart = |ids: [usize; 3]| ids.map(|i| self.near.charts[i]).into_iter().max().unwrap();
        self.near.raster(w, h, |t, ids, _, _| {
            drawn[t] = 1;
            if self.surface[t] == [0.; 3] {
                wants[t] = chart(ids);
            }
        });
        let mut seeds: Vec<u8> = drawn
            .iter()
            .zip(&self.surface)
            .map(|(&d, &s)| u8::from(d != 0 && s != [0.; 3] && s[0].is_finite()))
            .collect();
        spread(w, &seeds, size, |n, t| {
            if drawn[n] == 0
                || self.surface[n] != [0.; 3]
                || (wants[n] >= 0 && wants[n] != self.owner[t])
            {
                return false;
            }
            self.surface[n] = self.surface[t];
            self.owner[n] = self.owner[t];
            true
        });
        drop(wants);
        let mut written = vec![0u8; size];
        let mut result = self.normals.clone();
        let mut previous = usize::MAX;
        let mut face_normal = [0.; 3];
        let mut island = -1;
        self.near.raster(w, h, |t, ids, weights, face| {
            if previous != face {
                face_normal = self.near.face_normal(ids);
                island = chart(ids);
                previous = face;
            }
            if written[t] == 2 || (island >= 0 && self.owner[t] >= 0 && self.owner[t] != island) {
                return;
            }
            let xyz = wide(self.surface[t]);
            // Don't transfer a folded feature onto a face pointing another way.
            if !xyz[0].is_finite() || dot(xyz, face_normal) < 0.2 {
                return;
            }
            let [u, b, n] = self.near.basis(ids, weights);
            let cofactor = cross(b, n);
            let det = dot(u, cofactor);
            if det.abs() < 1e-6 {
                return;
            }
            let Some(v) = normalized([
                dot(xyz, cofactor) / det,
                dot(xyz, cross(n, u)) / det,
                dot(xyz, cross(u, b)) / det,
            ]) else {
                return;
            };
            if written[t] != 0 && dot(wide(result[t]), v) <= 0.99 {
                written[t] = 2;
                result[t] = self.normals[t];
            } else {
                written[t] = 1;
                result[t] = narrow(v);
            }
        });
        // Keep subpixel faces. No centre sample is needed to read a texel.
        for tri in &self.near.index {
            let [a, b, c] = tri.map(|i| {
                let p = self.near.vertex[i as usize];
                ((p[7] as f64 * h as f64) as usize).min(h - 1) * w
                    + ((p[6] as f64 * w as f64) as usize).min(w - 1)
            });
            if a == b && b == c {
                drawn[a] = 1;
            }
        }
        seeds.copy_from_slice(&drawn);
        spread(w, &seeds, 8, |n, t| {
            if drawn[n] != 0 {
                return false;
            }
            drawn[n] = 1;
            result[n] = result[t];
            true
        });
        self.normals = result;
    }
}

thread_local! {static MAP: RefCell<Map> = RefCell::new(Map::default());}

#[unsafe(no_mangle)]
pub extern "C" fn car_normals_room(
    w: usize,
    h: usize,
    nv: usize,
    nt: usize,
    mv: usize,
    mt: usize,
) -> usize {
    if w == 0 || h == 0 || w > 4096 || h > 4096 || [nv, nt, mv, mt].iter().any(|&n| n > 1_000_000) {
        return 0;
    }
    MAP.with_borrow_mut(|map| {
        map.width = w;
        map.height = h;
        map.full.resize(nv, nt);
        map.near.resize(mv, mt);
        map.normals.resize(w * h, [0.; 3]);
        map.surface.resize(w * h, [0.; 3]);
        map.owner.resize(w * h, -1);
    });
    1
}

// Separate flat arrays, never a Rust struct over the ABI. Obtain fresh views
// after the solve: a memory growth may detach the old Wasm buffer.
#[unsafe(no_mangle)]
pub extern "C" fn car_normals_buffer(slot: usize) -> usize {
    MAP.with_borrow_mut(|m| match slot {
        0 => m.normals.as_mut_ptr() as usize,
        1 => m.full.vertex.as_mut_ptr() as usize,
        2 => m.full.frame.as_mut_ptr() as usize,
        3 => m.full.index.as_mut_ptr() as usize,
        4 => m.full.charts.as_mut_ptr() as usize,
        5 => m.near.vertex.as_mut_ptr() as usize,
        6 => m.near.frame.as_mut_ptr() as usize,
        7 => m.near.index.as_mut_ptr() as usize,
        8 => m.near.charts.as_mut_ptr() as usize,
        9 => m.surface.as_mut_ptr() as usize,
        10 => m.owner.as_mut_ptr() as usize,
        _ => 0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn car_normals_solve() -> usize {
    MAP.with_borrow_mut(|m| {
        if m.width == 0 || !m.full.valid() || !m.near.valid() {
            return 0;
        }
        m.project();
        if !m.near.index.is_empty() {
            m.carry();
        }
        1
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_carry_inputs_before_rasterizing() {
        assert_eq!(car_normals_room(0, 4, 3, 1, 0, 0), 0);
        assert_eq!(car_normals_room(4096, 4097, 0, 0, 0, 0), 0);
        assert_eq!(car_normals_room(4, 4, 3, 1, 3, 1), 1);
        assert_eq!(car_normals_buffer(usize::MAX), 0);
        MAP.with_borrow_mut(|m| m.full.index[0] = [0, 1, 3]);
        assert_eq!(car_normals_solve(), 0);
        MAP.with_borrow_mut(|m| {
            m.full.index[0] = [0, 1, 2];
            m.near.frame[0][1] = f32::NAN;
        });
        assert_eq!(car_normals_solve(), 0);
        MAP.with_borrow_mut(|m| m.near.frame[0][1] = 0.);
        assert_eq!(car_normals_solve(), 1);
    }
}
