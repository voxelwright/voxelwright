//! Offline source normal fairing. One CSR, one solve for both classes. Every
//! reduction is local to a vertex, in fixed order regardless of worker count.
use std::{
    io::{self, Read, Write},
    thread,
    time::Instant,
};
mod shape;

type V = [f32; 3];
type D = [f64; 3];

fn wide(v: V) -> D {
    v.map(f64::from)
}
fn dot(a: D, b: D) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn sub(a: D, b: D) -> D {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn add_scaled(a: &mut D, b: D, w: f64) {
    for k in 0..3 {
        a[k] += b[k] * w;
    }
}
fn unit(v: D, fallback: V) -> V {
    let l = dot(v, v).sqrt();
    if l > 0. {
        v.map(|x| (x / l) as f32)
    } else {
        fallback
    }
}
fn parallel<T: Send>(out: &mut [T], workers: usize, f: impl Fn(usize) -> T + Sync) {
    let stride = out.len().div_ceil(workers).max(4096);
    thread::scope(|s| {
        for (i, chunk) in out.chunks_mut(stride).enumerate() {
            let f = &f;
            s.spawn(move || {
                for (j, t) in chunk.iter_mut().enumerate() {
                    *t = f(i * stride + j)
                }
            });
        }
    });
}

struct Rings {
    start: Vec<usize>,
    edges: Vec<u32>,
}
impl Rings {
    fn build(indices: &[u32], n: usize) -> Self {
        let mut start = vec![0; n + 1];
        for &i in indices {
            start[i as usize] += 2;
        }
        let mut len = 0;
        for off in &mut start {
            len += *off;
            *off = len;
        }
        let mut edges = vec![0; len];
        for &[a, b, c] in indices.as_chunks::<3>().0 {
            for (i, j, k) in [(a, b, c), (b, c, a), (c, a, b)] {
                let end = &mut start[i as usize];
                *end -= 2;
                edges[*end] = j;
                edges[*end + 1] = k;
            }
        }
        len = 0;
        for i in 0..n {
            let range = start[i]..start[i + 1];
            edges[range.clone()].sort_unstable();
            start[i] = len;
            let mut prev = u32::MAX;
            for j in range {
                let id = edges[j];
                if id != prev {
                    edges[len] = id;
                    len += 1;
                    prev = id;
                }
            }
        }
        start[n] = len;
        edges.truncate(len);
        Self { start, edges }
    }
    fn at(&self, i: usize) -> &[u32] {
        &self.edges[self.start[i]..self.start[i + 1]]
    }
}

struct Settings {
    iterations: usize,
    graph_range: f64,
    cell: f64,
    radius: f64,
    angle_range: f64,
    passes: usize,
    plane: f64,
    workers: usize,
}
const SKIP: u8 = 2;
fn diffuse(normals: &mut Vec<V>, rings: &Rings, class: &[u8], opts: &Settings) {
    let mut next = normals.clone();
    for _ in 0..opts.iterations {
        parallel(&mut next, opts.workers, |i| {
            if class[i] == SKIP {
                return normals[i];
            }
            let g = wide(normals[i]);
            let mut sum = g;
            for &j in rings.at(i) {
                let j = j as usize;
                if class[i] != class[j] {
                    continue;
                }
                let v = wide(normals[j]);
                add_scaled(&mut sum, v, ((dot(g, v) - 1.) * opts.graph_range).exp());
            }
            unit(sum, normals[i])
        });
        std::mem::swap(normals, &mut next);
    }
}

#[derive(Clone, Copy, Default)]
struct Cluster {
    p: V,
    normal: V,
    weight: f64,
}
struct Grid {
    lo: [i32; 3],
    dims: [usize; 3],
    radius: f64,
    start: Vec<usize>,
    sorted: Vec<Cluster>,
}
impl Grid {
    // Count-sort into radius-sized buckets with a one-bucket border, class
    // as the outer dimension. The innermost three z buckets are contiguous.
    fn index(&self, p: V, c: u8) -> usize {
        let [x, y, z] = std::array::from_fn(|k| {
            ((p[k] as f64 / self.radius).floor() as i32 - self.lo[k] + 1) as usize
        });
        let [nx, ny, nz] = self.dims;
        ((c as usize * nx + x) * ny + y) * nz + z
    }
    fn build(points: &[V], normals: &[V], class: &[u8], opts: &Settings) -> Self {
        let mut lo = [i32::MAX; 3];
        let mut hi = [i32::MIN; 3];
        let mut keys = Vec::with_capacity(points.len());
        for (i, &p) in points.iter().enumerate() {
            if class[i] == SKIP {
                continue;
            }
            let mut key = class[i] as u64;
            for k in 0..3 {
                let x = (p[k] as f64 / opts.radius).floor() as i32;
                lo[k] = lo[k].min(x);
                hi[k] = hi[k].max(x);
                let cell = (p[k] as f64 / opts.cell).floor();
                assert!(
                    cell.abs() < 65536.,
                    "fair: position outside packed cell range"
                );
                key = (key << 17) | ((cell as i32 + 65536) as u64);
            }
            for a in normals[i] {
                key = (key << 1) | u64::from(a > 0.);
            }
            keys.push((key, i as u32));
        }
        keys.sort_unstable();
        let dims: [usize; 3] = std::array::from_fn(|k| (hi[k] as i64 - lo[k] as i64 + 3) as usize);
        let size = 2 * dims[0] * dims[1] * dims[2];
        assert!(size < 16_000_000, "fair: spatial grid too large");
        let mut grid = Self {
            lo,
            dims,
            radius: opts.radius,
            start: vec![0; size + 1],
            sorted: Vec::new(),
        };
        let mut clusters = Vec::new();
        for group in keys.chunk_by(|a, b| a.0 == b.0) {
            let i = group[0].1 as usize;
            let mut p = [0.; 3];
            let mut normal = [0.; 3];
            for &(_, id) in group {
                add_scaled(&mut p, wide(points[id as usize]), 1.);
                add_scaled(&mut normal, wide(normals[id as usize]), 1.);
            }
            let weight = group.len() as f64;
            let cluster = Cluster {
                p: p.map(|x| (x / weight) as f32),
                normal: unit(normal, normals[i]),
                weight,
            };
            let bucket = grid.index(cluster.p, class[i]);
            grid.start[bucket] += 1;
            clusters.push((i, bucket, cluster));
        }
        let mut total = 0;
        for off in &mut grid.start {
            total += *off;
            *off = total;
        }
        grid.sorted.resize(total, Cluster::default());
        // Match the original first-seen cluster order within each bucket.
        clusters.sort_unstable_by_key(|c| c.0);
        for (_, id, c) in clusters.into_iter().rev() {
            grid.start[id] -= 1;
            grid.sorted[grid.start[id]] = c;
        }
        grid
    }
}
fn ball(points: &[V], normals: &mut Vec<V>, class: &[u8], opts: &Settings) {
    if class.iter().all(|&c| c == SKIP) {
        return;
    }
    let r2 = opts.radius * opts.radius;
    let spread = 2. / r2;
    let mut next = normals.clone();
    for _ in 0..opts.passes {
        let grid = Grid::build(points, normals, class, opts);
        let [_, ny, nz] = grid.dims;
        parallel(&mut next, opts.workers, |i| {
            if class[i] == SKIP {
                return normals[i];
            }
            let p = wide(points[i]);
            let g = wide(normals[i]);
            let start = grid.index(points[i], class[i]) - ny * nz - nz - 1;
            let mut sum = [0.; 3];
            for x in 0..3 {
                for y in 0..3 {
                    let id = start + (x * ny + y) * nz;
                    for c in &grid.sorted[grid.start[id]..grid.start[id + 3]] {
                        let e = sub(wide(c.p), p);
                        let d2 = dot(e, e);
                        if d2 > r2 {
                            continue;
                        }
                        let h = wide(c.normal);
                        let cos = dot(g, h);
                        if cos < 0.5 || dot(e, g).abs() > opts.plane {
                            continue;
                        }
                        let w =
                            c.weight * (-d2 * spread).exp() * ((cos - 1.) * opts.angle_range).exp();
                        add_scaled(&mut sum, h, w);
                    }
                }
            }
            unit(sum, normals[i])
        });
        std::mem::swap(normals, &mut next);
    }
}

// Private pipe format: little-endian u32 triangles, one byte per class,
// then xyz float32 triples. Keep the codec safe and independent of padding.
fn main() -> io::Result<()> {
    let args: Vec<f64> = std::env::args()
        .skip(1)
        .map(|s| s.parse().unwrap())
        .collect();
    let [
        n,
        m,
        it,
        sigma,
        cell,
        radius,
        angle,
        passes,
        tangent,
        workers,
        mid,
    ] = args[..]
    else {
        panic!("fair: invalid parameters")
    };
    assert!(
        args.iter().all(|v| v.is_finite())
            && (3.0..=3e6).contains(&n)
            && (3.0..=18e6).contains(&m)
            && m % 3. == 0.
    );
    assert!(
        (0.0..=1000.).contains(&it)
            && (0.0..=16.).contains(&passes)
            && cell >= 0.01
            && radius >= 0.1
            && sigma > 0.
            && angle > 0.
            && tangent >= 0.
            && mid <= 65536.
    );
    let (n, m) = (n as usize, m as usize);
    let opts = Settings {
        iterations: it as usize,
        graph_range: 1. / sigma.to_radians().powi(2),
        cell,
        radius,
        angle_range: 1. / angle.to_radians().powi(2),
        passes: passes as usize,
        plane: tangent * radius,
        workers: (workers as usize).clamp(1, 32),
    };
    let mut input = io::stdin().lock();
    let mut raw = vec![0; m * 4];
    input.read_exact(&mut raw)?;
    let indices: Vec<_> = raw
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(u32::from_le_bytes)
        .collect();
    assert!(
        indices.iter().all(|&i| (i as usize) < n),
        "fair: vertex index out of bounds"
    );
    let mut class = vec![0; n];
    input.read_exact(&mut class)?;
    assert!(class.iter().all(|&c| c <= SKIP));
    raw.resize(n * 12, 0);
    let mut read = || -> io::Result<Vec<V>> {
        input.read_exact(&mut raw)?;
        Ok(raw
            .as_chunks::<12>()
            .0
            .iter()
            .map(|v| {
                std::array::from_fn(|k| f32::from_le_bytes(v[4 * k..4 * k + 4].try_into().unwrap()))
            })
            .collect())
    };
    let mut points = read()?;
    let mut normals = read()?;
    drop(raw);
    assert!(
        points
            .iter()
            .flatten()
            .all(|x| x.is_finite() && x.abs() < 65536.)
            && normals.iter().flatten().all(|x| x.is_finite())
    );
    let t = Instant::now();
    let rings = Rings::build(&indices, n);
    let a = t.elapsed();
    if mid > 0. {
        shape::fair(
            &mut points,
            &normals,
            &rings,
            &indices,
            &class,
            mid,
            opts.workers,
        );
    }
    // The optional geometry pass also protects sharp shading ridges.
    // A single ridge vertex may otherwise share a normal octant with a
    // smooth panel and disappear into the same cluster before weighting.
    if mid > 0. {
        let cos = 30_f64.to_radians().cos();
        for (i, c) in class.iter_mut().enumerate() {
            if rings
                .at(i)
                .iter()
                .any(|&j| dot(wide(normals[i]), wide(normals[j as usize])) < cos)
            {
                *c = SKIP;
            }
        }
    }
    let b = t.elapsed();
    diffuse(&mut normals, &rings, &class, &opts);
    let c = t.elapsed();
    ball(&points, &mut normals, &class, &opts);
    eprintln!(
        "car-fair: rings {a:.2?}, shape {:.2?}, graph {:.2?}, ball {:.2?}",
        b - a,
        c - b,
        t.elapsed() - c
    );
    let mut output = io::stdout().lock();
    for v in [normals, points].iter().take(if mid > 0. { 2 } else { 1 }) {
        let bytes: Vec<_> = v.iter().flatten().flat_map(|x| x.to_le_bytes()).collect();
        output.write_all(&bytes)?;
    }
    Ok(())
}
