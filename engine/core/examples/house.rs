//! Draws a whole building to a picture with the core alone, in a second or two: for shaping a style's rules (#2580).
//!
//!   node engine/sf/houses.mjs write /tmp/city.hse
//!   cargo run --release --example house -- /tmp/city.hse palette.txt out.ppm [index | row] [look] [degrees wide] [pixels 1600x900]
//!
//! `row` stands every house of the file side by side, each on the slope of its own lot, the next where the last one ends.
//! `look` is `eye a,o,y at a,o,y` in metres of the house's own frame (its front corner the zero, the street at o < 0), or one
//! of: start, corner, front, side, roof, shop, tower, left, back, base, crown. The light is simple: sun, sky, corners. Judge shape and colour here only.
use std::collections::HashMap;
use std::io::Write;
use village_core::houses::{self, House};

/// Bricks of quarter cells: none, all of one kind, or each its own.
enum Brick {
    One(u16),
    Many(Box<[u16; 512]>),
}

struct World {
    /// Where its house stands in a row of them, quarter cells.
    at: [f32; 3],
    low: [i32; 3],
    n: [i32; 3],
    bricks: Vec<Brick>,
    /// The coat on its panes.
    glass: u8,
}

fn solid(house: &House, low: [i32; 3], n: [i32; 3]) -> World {
    let threads = std::thread::available_parallelism().map_or(8, |v| v.get());
    let columns: Vec<(i32, i32)> = (0..n[2]).flat_map(|z| (0..n[0]).map(move |x| (x, z))).collect();
    let made: Vec<Vec<(usize, Brick)>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads).map(|t| {
            let columns = &columns;
            s.spawn(move || {
                let mut out = Vec::new();
                let (mut near, mut quarters) = (Vec::new(), Box::new([[0u16; 256]; 16]));
                for &(bx, bz) in columns.iter().skip(t).step_by(threads) {
                    // A brick is two cells wide: four columns of cells, each in quarters where it is told in those.
                    let tall = n[1] as usize * 8;
                    let mut grid = vec![0u16; tall * 64];
                    for (cx, cz) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                        let (qx, qz) = (low[0] + bx * 8 + cx * 4, low[2] + bz * 8 + cz * 4);
                        let place = ((qx as f32 + 2.0) / houses::Q, (qz as f32 + 2.0) / houses::Q);
                        for part in (0..tall).step_by(256) {
                            let foot = (low[1] + part as i32) as f32 / houses::Q;
                            let mut whole = [0u16; 64];
                            house.column(place, foot + 0.05, 0.1, 0..64, &mut whole);
                            let told = house.quarters(place, [1.0, 0.0], foot, 0.1, &mut near, &mut quarters);
                            for y in 0..256.min(tall - part) {
                                for z in 0..4 {
                                    for x in 0..4 {
                                        let k = if told >> (y / 4) & 1 != 0 { quarters[z * 4 + x][y] } else { whole[y / 4] };
                                        grid[(part + y) * 64 + (cz as usize * 4 + z) * 8 + cx as usize * 4 + x] = k;
                                    }
                                }
                            }
                        }
                    }
                    for by in 0..n[1] as usize {
                        let cells: &[u16] = &grid[by * 512..(by + 1) * 512];
                        let at = ((by as i32 * n[2] + bz) * n[0] + bx) as usize;
                        if cells.iter().all(|&k| k == cells[0]) {
                            if cells[0] != 0 { out.push((at, Brick::One(cells[0]))); }
                        } else {
                            out.push((at, Brick::Many(cells.to_vec().into_boxed_slice().try_into().unwrap())));
                        }
                    }
                }
                out
            })
        }).collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let mut bricks: Vec<Brick> = (0..(n[0] * n[1] * n[2])).map(|_| Brick::One(0)).collect();
    for (at, b) in made.into_iter().flatten() {
        bricks[at] = b;
    }
    World { at: [0.0; 3], low, n, bricks, glass: house.glass }
}

struct Hit {
    t: f32,
    kind: u16,
    n: [f32; 3],
}

impl World {
    /// First thing met; clear glass is passed and counted, `pane` the side of the first of it.
    fn cast(&self, o: [f32; 3], d: [f32; 3], most: f32, glass: &mut u32, pane: &mut Option<(f32, usize)>) -> Option<Hit> {
        let o = [0, 1, 2].map(|i| o[i] - self.at[i]);
        let inv = d.map(|v| if v.abs() < 1e-9 { 1e9 } else { 1.0 / v });
        let (mut t0, mut t1) = (0.0f32, most);
        for i in 0..3 {
            let (a, b) = ((self.low[i] as f32 - o[i]) * inv[i], ((self.low[i] + self.n[i] * 8) as f32 - o[i]) * inv[i]);
            t0 = t0.max(a.min(b));
            t1 = t1.min(a.max(b));
        }
        if t0 >= t1 { return None; }
        let mut t = t0 + 1e-3;
        let mut axis = 1;
        let mut in_glass = false;
        while t < t1 {
            let p = [0, 1, 2].map(|i| (o[i] + d[i] * t).floor() as i32);
            let l = [0, 1, 2].map(|i| (p[i] - self.low[i]).clamp(0, self.n[i] * 8 - 1));
            let b = l.map(|v| v >> 3);
            let brick = &self.bricks[((b[1] * self.n[2] + b[2]) * self.n[0] + b[0]) as usize];
            let (k, size) = match brick {
                Brick::One(k) => (*k, 8),
                Brick::Many(cells) => (cells[((l[1] & 7) * 64 + (l[2] & 7) * 8 + (l[0] & 7)) as usize], 1),
            };
            if k & 15 == 11 {
                if !in_glass { *glass += 1; }
                if pane.is_none() { *pane = Some((t, axis)); }
                in_glass = true;
            } else if k != 0 {
                let mut n = [0.0; 3];
                n[axis] = -d[axis].signum();
                return Some(Hit { t, kind: k, n });
            } else { in_glass = false; }
            let mut next = f32::MAX;
            for i in 0..3 {
                let low = (if size == 8 { self.low[i] + b[i] * 8 } else { p[i] }) as f32;
                let edge = if d[i] > 0.0 { low + size as f32 } else { low };
                let at = (edge - o[i]) * inv[i];
                if at < next { next = at; axis = i; }
            }
            t = next.max(t) + 2e-3;
        }
        None
    }
}

/// The same through every house there is.
fn cast(all: &[World], o: [f32; 3], d: [f32; 3], most: f32, glass: &mut u32) -> Option<Hit> {
    cast_pane(all, o, d, most, glass, &mut None)
}

fn cast_pane(all: &[World], o: [f32; 3], d: [f32; 3], most: f32, glass: &mut u32, pane: &mut Option<(f32, usize, u8)>) -> Option<Hit> {
    let mut first: Option<Hit> = None;
    for world in all {
        let (mut panes, mut own) = (0, None);
        let hit = world.cast(o, d, first.as_ref().map_or(most, |h| h.t), &mut panes, &mut own);
        if let Some((t, axis)) = own.filter(|p| pane.is_none_or(|q| p.0 < q.0)) {
            *pane = Some((t, axis, world.glass));
        }
        *glass += panes;
        first = hit.or(first);
    }
    first
}

fn norm(v: [f32; 3]) -> [f32; 3] {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    v.map(|x| x / l)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let size: (usize, usize) = args.get(6).and_then(|v| v.split_once('x')).map_or((1600, 900), |(w, h)| (w.parse().unwrap(), h.parse().unwrap()));
    let sites = houses::record::decode(&std::fs::read(&args[0]).unwrap()).expect("a sound section");
    let palette: Vec<[f32; 3]> = std::fs::read_to_string(&args[1]).unwrap().lines().map(|l| { let v: Vec<f32> = l.split(' ').map(|x| x.parse().unwrap()).collect(); [v[0], v[1], v[2]] }).collect();
    let row = args.get(3).is_some_and(|v| v == "row");
    let site = &sites[if row { 0 } else { args.get(3).map_or(0, |v| v.parse().unwrap()) }];
    let stood: Vec<&houses::record::Site> = if row { sites.iter().collect() } else { vec![site] };
    let t = std::time::Instant::now();
    let (mut worlds, mut lamps_at, mut along, mut up) = (Vec::new(), Vec::new(), 0.0f32, 0.0f32);
    let mut stands = Vec::new();
    for site in &stood {
        let made = std::time::Instant::now();
        let house = houses::make(site);
        let [solids, parts, places] = house.counts();
        println!("plan {:?}: {solids} solids, {parts} parts, {places} places, {} faces, {} lamps, {} KB", made.elapsed(), house.faces.len(), house.lamps.len(), house.heap_bytes() / 1024);
        let r = house.reach().map(|v| (v * houses::Q) as i32);
        let low = [r[0] - 160, r[1].max(-24), r[2] - 400].map(|v| v.div_euclid(8) * 8);
        let n = [(r[3] + 80 - low[0]) / 8 + 1, (r[4] - low[1]) / 8 + 2, (r[5] + 80 - low[2]) / 8 + 1];
        let mut world = solid(&house, low, n);
        if !stands.is_empty() {
            up -= site.ground(0, 0.0);
        }
        world.at = [along, up.round(), 0.0];
        lamps_at.extend(house.lamps.iter().map(|l| [0, 1, 2].map(|i| l.at[i] + world.at[i])));
        stands.push((along, up, (*site).clone()));
        along += f32::from(site.width);
        up += site.ground(0, f32::from(site.width));
        worlds.push(world);
    }
    println!("cells {:?}", t.elapsed());
    let (w, d) = (f32::from(site.width) / houses::Q, f32::from(site.depth) / houses::Q);
    let ground = |a: f32| site.ground(0, a * houses::Q) / houses::Q;
    let tall = worlds[0].low[1] as f32 / houses::Q + worlds[0].n[1] as f32 * 0.2;
    // Far enough to see all of it, from above the street, the front on the right.
    let fov = args.get(5).map_or(68.0f32, |v| v.parse().unwrap());
    let tan = (fov.to_radians() * 0.5).tan();
    let far = (tall * 0.56 / (tan * size.1 as f32 / size.0 as f32)).max((w + d) * 0.36 / tan) + (w + d) * 0.3;
    let named: HashMap<&str, [f32; 6]> = HashMap::from([
        ("start", [-0.5, -7.6, ground(0.0) + 1.9, 16.0, -1.0, ground(0.0) + 1.5]),
        ("corner", [-9.0, -9.0, ground(0.0) + 1.7, 3.0, 3.0, ground(0.0) + 5.5]),
        ("front", [w * 0.5, -17.0, ground(w * 0.5) + 3.0, w * 0.5, 0.0, ground(0.0) + 5.0]),
        ("side", [-18.0, d * 0.5, ground(0.0) + 3.0, 0.0, d * 0.5, ground(0.0) + 5.0]),
        ("roof", [-8.0, -10.0, ground(0.0) + 26.0, w * 0.5, d * 0.45, ground(0.0) + 12.0]),
        ("shop", [1.6, 1.6, ground(0.0) + 1.9, 9.0, 7.0, ground(0.0) + 1.0]),
        ("tower", [w * 0.5 - far * 0.55, d * 0.5 - far * 0.83, tall * 0.3 + 6.0, w * 0.5, d * 0.5, tall * 0.48]),
        ("back", [w * 0.5 + far * 0.6, d * 0.5 + far * 0.8, tall * 0.3 + 6.0, w * 0.5, d * 0.5, tall * 0.48]),
        ("left", [w * 0.5 + far * 0.55, d * 0.5 - far * 0.83, tall * 0.3 + 6.0, w * 0.5, d * 0.5, tall * 0.48]),
        ("base", [-14.0, -30.0, ground(0.0) + 2.0, w * 0.45, 0.0, ground(0.0) + 9.0]),
        ("crown", [w * 0.5 - far * 0.3, d * 0.5 - far * 0.42, tall + 22.0, w * 0.5, d * 0.5, tall - 12.0]),
        ("above", [w * 0.55, d * 0.5, ground(0.0) + 34.0, w * 0.5, d * 0.52, ground(0.0) + 12.0]),
    ]);
    let look = args.get(4).map_or("corner", |v| v.as_str());
    let v = named.get(look).copied().unwrap_or_else(|| { let v: Vec<f32> = look.split(',').map(|x| x.parse().unwrap()).collect(); [v[0], v[1], v[2], v[3], v[4], v[5]] });
    let (eye, to) = ([v[0], v[2], v[1]].map(|v| v * houses::Q), [v[3], v[5], v[4]].map(|v| v * houses::Q));
    let f = norm([to[0] - eye[0], to[1] - eye[1], to[2] - eye[2]]);
    // `a` runs to the left for one who looks at the front.
    let right = norm([-f[2], 0.0, f[0]]);
    let up = [right[1] * f[2] - right[2] * f[1], right[2] * f[0] - right[0] * f[2], right[0] * f[1] - right[1] * f[0]];
    let up = if up[1] < 0.0 { up.map(|v| -v) } else { up };
    let sun = norm([-0.55, 0.62, -0.5]);
    let own: HashMap<u16, [f32; 3]> = HashMap::from([(7, [0.4, 0.39, 0.37]), (8, [0.32, 0.12, 0.08]), (9, [0.68, 0.66, 0.6]), (10, [0.25, 0.15, 0.08]), (12, [0.3, 0.31, 0.33]), (14, [0.16, 0.15, 0.15])]);
    let albedo = |k: u16| if k >> 8 == 0 { own.get(&(k & 15)).copied().unwrap_or([0.4; 3]) } else { palette[usize::from(k >> 8)] };
    let shade = |px: f32, py: f32, seed: u32| -> [f32; 3] {
        let (sx, sy) = ((px / size.0 as f32 * 2.0 - 1.0) * tan, (1.0 - py / size.1 as f32 * 2.0) * tan * size.1 as f32 / size.0 as f32);
        let d = norm([0, 1, 2].map(|i| f[i] + right[i] * sx + up[i] * sy));
        let (mut glass, mut pane) = (0, None);
        let hit = cast_pane(&worlds, eye, d, 40_000.0, &mut glass, &mut pane);
        // The pavement: the street's own slope.
        let floor = {
            let mut t = 0.0;
            let mut found = None;
            while t < 40_000.0 && found.is_none() {
                let p = [0, 1, 2].map(|i| eye[i] + d[i] * t);
                let (from, high, on) = stands.iter().rev().find(|s| p[0] >= s.0).unwrap_or(&stands[0]);
                let g = high + on.ground(0, p[0] - from) + if p[2] > 0.0 && p[0] < 0.0 { site.ground(1, p[2]) - site.ground(1, 0.0) } else { 0.0 };
                if p[1] < g { found = Some(t); }
                t += ((p[1] - g).abs() * 0.4).max(0.5);
            }
            found
        };
        // Below the horizon a pane mirrors the city across the street.
        let above = |d: [f32; 3]| if d[1] < 0.0 { [0.24, 0.24, 0.25].map(|v| v + 0.3 * (1.0 + d[1] * 3.0).max(0.0)) } else { [0.30, 0.47, 0.80].map(|v: f32| v + (1.0 - d[1]).powi(3) * 0.4) };
        let sky = above(d);
        // A coated pane is the sky it mirrors, and dims the room behind it in its own colour.
        let coat = pane.filter(|p| p.2 != 0 && hit.as_ref().is_none_or(|h| p.0 < h.t)).map(|(_, axis, c)| {
            let mut to = d;
            to[axis] = -to[axis];
            let slant = 0.16 + 0.84 * (1.0 - d[axis].abs()).powi(4);
            let own = palette[usize::from(c)];
            (own, above(to).map(|v| v * slant))
        });
        let seen = |c: [f32; 3]| coat.map_or(c, |(own, mirrored)| [0, 1, 2].map(|i| c[i] * own[i].sqrt() * 0.55 + own[i] * 0.25 + mirrored[i]));
        let (t, base, n, lit) = match (&hit, floor) {
            (Some(h), g) if g.is_none_or(|g| h.t < g) => (h.t, albedo(h.kind), h.n, h.kind & 15 == 15),
            (_, Some(g)) => (g, [0.2, 0.2, 0.2], [0.0, 1.0, 0.0], false),
            _ => return seen(sky),
        };
        if lit { return seen(base.map(|v| v * 3.0)); }
        let p = [0, 1, 2].map(|i| eye[i] + d[i] * t + n[i] * 0.06);
        let cos = (n[0] * sun[0] + n[1] * sun[1] + n[2] * sun[2]).max(0.0);
        let mut through = 0;
        let bright = if cos > 0.0 && cast(&worlds, p, sun, 3000.0, &mut through).is_none() { cos * 2.6 * 0.8f32.powi(through as i32) } else { 0.0 };
        let mut open = 0.0;
        let rays = 10;
        for i in 0..rays {
            let h = |j: u32| { let mut v = seed.wrapping_mul(747796405).wrapping_add(i * 97 + j * 31337); v ^= v >> 15; v = v.wrapping_mul(0x2c1b3c6d); v ^= v >> 12; (v & 0xffff) as f32 / 65535.0 };
            let (z, a) = (h(1) * 2.0 - 1.0, h(2) * std::f32::consts::TAU);
            let r = (1.0 - z * z).max(0.0).sqrt();
            let s = norm([n[0] + r * a.cos() * 0.98, n[1] + z * 0.98, n[2] + r * a.sin() * 0.98]);
            match cast(&worlds, p, s, 400.0, &mut through) { None => open += if s[1] > 0.0 { 1.0 } else { 0.45 }, Some(h) => open += 0.25 * (h.t / 400.0).min(1.0) + 0.06 }
        }
        let open = open / rays as f32;
        let tint = 0.86f32.powi(glass as i32);
        // The lamps of the rooms, each seen or not.
        let mut lamps = 0.0;
        for lamp in &lamps_at {
            let to = [0, 1, 2].map(|i| lamp[i] - p[i]);
            let d2 = to.iter().map(|v| v * v).sum::<f32>();
            if d2 > 260.0 * 260.0 { continue; }
            let long = d2.sqrt().max(1.0);
            let way = to.map(|v| v / long);
            let cos = n[0] * way[0] + n[1] * way[1] + n[2] * way[2];
            if cos > 0.0 && cast(&worlds, p, way, long - 14.0, &mut through).is_none() { lamps += cos * 5200.0 / (d2 + 1600.0) * (1.0 - long / 260.0); }
        }
        seen([0, 1, 2].map(|i| (base[i] * (bright * [1.0, 0.93, 0.8][i] + open * [0.62, 0.72, 0.9][i] + lamps * [1.0, 0.8, 0.55][i])) * tint + if glass > 0 && coat.is_none() { sky[i] * 0.05 } else { 0.0 }))
    };
    let threads = std::thread::available_parallelism().map_or(8, |v| v.get());
    let rows: Vec<(usize, Vec<u8>)> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads).map(|k| { let shade = &shade; s.spawn(move || (k..size.1).step_by(threads).map(|y| {
            let mut row = Vec::with_capacity(size.0 * 3);
            for x in 0..size.0 {
                let mut c = [0.0f32; 3];
                for (i, (dx, dy)) in [(0.25, 0.3), (0.75, 0.7), (0.3, 0.8), (0.8, 0.2)].into_iter().enumerate() {
                    let v = shade(x as f32 + dx, y as f32 + dy, ((y * size.0 + x) * 4 + i) as u32);
                    for i in 0..3 { c[i] += v[i] * 0.25; }
                }
                row.extend(c.map(|v| { let v = v * 0.9; ((v * (2.51 * v + 0.03) / (v * (2.43 * v + 0.59) + 0.14)).clamp(0.0, 1.0).powf(1.0 / 2.2) * 255.0) as u8 }));
            }
            (y, row)
        }).collect::<Vec<_>>()) }).collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    let mut picture = vec![0; size.0 * size.1 * 3];
    for (y, row) in rows { picture[y * size.0 * 3..(y + 1) * size.0 * 3].copy_from_slice(&row); }
    let mut file = std::fs::File::create(&args[2]).unwrap();
    writeln!(file, "P6 {} {} 255", size.0, size.1).unwrap();
    file.write_all(&picture).unwrap();
    println!("picture {:?}", t.elapsed());
}
