//! Private reconstruction baker driven by bay/recon/pack.mjs. Use the game's
//! own terrain, structural solver and codecs. Nothing here runs on the page.
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    io::{self, Read},
    path::Path,
};
use village_core::{
    bay,
    kinds::{CONCRETE, EARTH, GLASS, STEEL, kind, material},
    landmarks::{self, Grid2D, LandmarkBrick, LandmarkPack, LandmarkVolume, OWNS_ALL, OwnsCell},
    support::{self, Region},
};

fn load(bytes: &[u8], take: fn() -> i32) {
    // SAFETY: room resizes the thread-local staging Vec to exactly this length.
    // No intervening core call or alias of the staging buffer.
    unsafe {
        bay::room(bytes.len()).copy_from_nonoverlapping(bytes.as_ptr(), bytes.len());
    }
    assert!(take() >= 0, "invalid Bay input");
}

fn volume(region: &Region, step: usize) -> LandmarkVolume {
    let [nx, ny, nz] = region.size;
    let mut bricks = BTreeMap::new();
    // Any occupied child keeps the wall. Use the modal non-air kind, breaking ties
    // by the first sample in scan order. All origins align to the world LOD grid.
    let mut counts = vec![0u16; 65536];
    let mut used = vec![];
    for y in (0..ny).step_by(step) {
        for z in (0..nz).step_by(step) {
            for x in (0..nx).step_by(step) {
                for j in y..y + step {
                    for k in z..z + step {
                        let i = region.at(x, j, k);
                        for &v in &region.cells[i..i + step] {
                            if v == 0 {
                                continue;
                            }
                            if counts[v as usize] == 0 {
                                used.push(v);
                            }
                            counts[v as usize] += 1;
                        }
                    }
                }
                let mut best = 0;
                for &v in &used {
                    if counts[v as usize] > counts[best as usize] {
                        best = v;
                    }
                }
                for v in used.drain(..) {
                    counts[v as usize] = 0;
                }
                if best == 0 {
                    continue;
                }
                let [a, b, c] = [x, y, z].map(|i| i / step);
                let brick = bricks.entry([a, b, c].map(|i| (i / 4) as i32)).or_insert([0; 64]);
                brick[LandmarkBrick::bit_index(a, b, c)] = best;
            }
        }
    }
    LandmarkVolume::from_bricks(step as u16, bricks)
}

fn verify(pack: &LandmarkPack, r: &Region) {
    // A thin wall must have a solid parent at every handover. Asking for
    // a step can fall back to a finer volume, so verify the actual spacing.
    let levels = [1, 2, 4, 8, 16].map(|s| {
        let volume = pack.volume_for_step(s).unwrap();
        assert_eq!(volume.step_dm, s, "missing level");
        volume
    });
    let v = levels[0];
    let [nx, ny, nz] = r.size;
    let mut count = 0;
    for y in 0..ny {
        for z in 0..nz {
            for x in 0..nx {
                let k = r.cells[r.at(x, y, z)];
                if k == 0 {
                    continue;
                }
                assert_eq!(v.sample_voxel(x as i32, y as i32, z as i32), k, "lost cell {x} {y} {z}");
                for level in &levels[1..] {
                    let s = usize::from(level.step_dm);
                    let [i, j, k] = [x, y, z].map(|n| (n / s) as i32);
                    assert_ne!(level.sample_voxel(i, j, k), 0, "hole at step {s}: {x} {y} {z}");
                }
                count += 1;
            }
        }
    }
    assert_eq!(
        count,
        v.bricks
            .iter()
            .map(|b| b.occ_lo.count_ones() + b.occ_hi.count_ones())
            .sum::<u32>()
    );
    assert!(count > 0, "empty replacement");
    println!("{}: {count} cells, {} bytes/core", pack.id, pack.heap_bytes());
}

// Promote only unsupported vertical runs rooted on supported material.
// The hidden structure is inferred, including dark mullions in glazing and the edge of a roof.
fn reinforce(r: &mut Region) {
    let [nx, _, nz] = r.size;
    let mut loose = support::loose(r);
    let layer = nx * nz;
    let (mut framed, mut glass) = (0, 0);
    for _ in 0..6 {
        let mut n = 0;

        for i in layer..r.cells.len() {
            if !loose[i] || loose[i - layer] || r.cells[i - layer] == 0 {
                continue;
            }

            for p in (i - layer..r.cells.len()).step_by(layer) {
                let k = r.cells[p];
                if k == 0 {
                    break;
                }
                if material(k) != STEEL && material(k) != EARTH {
                    glass += usize::from(material(k) == GLASS);
                    r.cells[p] = kind(STEEL, if material(k) == GLASS { 14 } else { (k >> 8) as u8 });
                    n += 1;
                }
            }
        }
        if n == 0 {
            break;
        }
        framed += n;
        loose = support::loose(r);
    }
    if loose.contains(&true) {
        // Say where, so the front that made it can be looked at.
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for (i, _) in loose.iter().enumerate().filter(|&(_, &l)| l) {
            let cell = [i % nx, i / layer, i % layer / nx];
            for j in 0..3 {
                lo[j] = lo[j].min(r.low[j] + cell[j] as i32);
                hi[j] = hi[j].max(r.low[j] + cell[j] as i32);
            }
        }
        panic!("nothing holds up the cells from {lo:?} to {hi:?}");
    }
    // Steel looks and breaks differently, and needing a lot of it means the shape is wrong.
    let solid = r.cells.iter().filter(|&&k| k != 0 && material(k) != EARTH).count();
    println!("inferred framing {framed} of {solid} cells, {glass} of them glass");
    assert!(framed * 100 < solid, "a frame of {framed} cells would hide a fault in the shape");
}

// Seat slabs on the surveyed grade. Ground is a temporary support anchor,
// never copied into a landmark. The original street owns it at runtime.
fn seat(r: &mut Region, owns: &mut [u32], lot: [i32; 4], base: i32, claimed: &mut HashSet<(i32, i32)>) -> Vec<i32> {
    let [ox, oy, oz] = r.low;
    let [nx, ny, nz] = r.size;
    let mut found = false;
    let mut ground = vec![0; nx * nz];
    let mut clipped = 0;
    let mut party = 0;
    let mut lost = Vec::new();
    for z in 0..nz {
        for x in 0..nx {
            let i = x + z * nx;
            let (wx, wz) = (ox + x as i32, oz + z as i32);
            let [class, surface, grade, _, _, _, _, ground_kind] = bay::street_probe(wx, wz);
            // The pavement's raised cap is above the sampled terrain. Outside
            // the replacement plan the original pavement owns that layer too.
            let raised =
                owns[i] == 0 && surface == 1 && i32::from(bay::kind_single(wx, grade + 1, wz)) == ground_kind;
            let g = grade + i32::from(raised);
            // A deep lot on a hillside climbs well over its own pavement: up to two floors here.
            assert!(
                class >= 0 && g >= oy && g < base + 60,
                "missing grade at {wx} {wz}: {g}"
            );
            ground[i] = g;

            let footing = r.cells[i + (base - oy) as usize * nx * nz] != 0;
            let mut occupied = false;
            for y in 0..ny {
                let at = r.at(x, y, z);
                let k = &mut r.cells[at];
                if oy + y as i32 <= g {
                    clipped += usize::from(*k != 0);
                    *k = EARTH as u16;
                } else {
                    if oy + (y as i32) < base && footing {
                        *k = u16::from(CONCRETE);
                    }
                    occupied |= *k != 0;
                }
            }
            if occupied || owns[i] != 0 {
                if let Some(bounds) = bay::building_bounds(wx, wz) {
                    if bounds != lot {
                        // Surveyed outlines of neighbours overlap by slivers. The release
                        // already gave each such column to one of them, and it stays there.
                        if owns[i] != 0 {
                            lost.push(i);
                            owns[i] = 0;
                        }
                        for y in (g - oy + 1) as usize..ny {
                            let at = r.at(x, y, z);
                            party += usize::from(r.cells[at] != 0);
                            r.cells[at] = 0;
                        }
                        continue;
                    }
                    found = true;
                }
                claim(claimed, wx, wz);
            }
        }
    }
    assert!(found, "lot missing from release");
    let kept = owns.iter().filter(|&&o| o != 0).count();
    let given = lost.len();
    assert!(given * 20 < kept, "a neighbour holds {given} of this plan's {} columns", given + kept);
    // Side walls are three cells thick: a deeper overlap would cut through one and open the rooms.
    let taken: HashSet<_> = lost.iter().copied().collect();
    for &i in &lost {
        let (x, z) = ((i % nx) as i32, (i / nx) as i32);
        let edge = (-2..=2).any(|a: i32| {
            (-2..=2).any(|b: i32| {
                let (x, z) = (x + a, z + b);
                let inside = x >= 0 && z >= 0 && (x as usize) < nx && (z as usize) < nz;
                let j = x as usize + z as usize * nx;
                !inside || owns[j] == 0 && !taken.contains(&j)
            })
        });
        assert!(edge, "a neighbour cuts through the side wall at {} {}", ox + x, oz + z);
    }
    let solid = r.cells.iter().filter(|&&k| k != 0 && material(k) != EARTH).count();
    assert!(clipped * 3 < solid, "the ground buries {clipped} cells and leaves {solid}");
    println!(
        "grade {}..{}, buried cells {clipped}, party wall trim {party}, columns left to a neighbour {given} of {}",
        ground.iter().min().unwrap(),
        ground.iter().max().unwrap(),
        given + kept
    );
    reinforce(r);
    for (i, k) in r.cells.iter_mut().enumerate() {
        if oy + (i / (nx * nz)) as i32 <= ground[i % (nx * nz)] {
            *k = 0;
        }
    }
    // The audit asks for air over the plan's ground. It may not where a neighbour stands.
    for i in lost {
        ground[i] = i32::MAX;
    }
    ground
}

fn claim(claimed: &mut HashSet<(i32, i32)>, x: i32, z: i32) {
    assert!(claimed.insert((x, z)), "overlap at {x} {z}");
}

fn main() {
    let args: Vec<_> = env::args().collect();
    let dir = Path::new(&args[1]);
    load(&fs::read(&args[2]).unwrap(), bay::load_rules);
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let mut words = input.split_ascii_whitespace().map(|w| w.parse::<i32>().unwrap());
    let mut packs = landmarks::decode_any(&fs::read(&args[3]).unwrap()).unwrap();
    let mut claimed = HashSet::new();
    let mut reaches = Vec::new();
    // Match the renderer's two available landmark slots per column. Padded
    // boxes can intersect even when the actual occupied columns are disjoint.
    let mut coverage = std::collections::HashMap::new();
    for _ in 0..words.next().unwrap() {
        let id = words.next().unwrap() as u32;
        let (x, z, turn) = (words.next().unwrap(), words.next().unwrap(), words.next().unwrap());
        let Some(pack) = packs.iter().find(|p| p.id == id) else {
            continue;
        };
        let [a, _, b, c, _, d] = pack.reach;
        let (sin, cos) = (turn as f32 * 1e-6).sin_cos();
        let (mut lo, mut hi) = ([i32::MAX; 2], [i32::MIN; 2]);
        for (u, w) in [(a, b), (a, d), (c, b), (c, d)] {
            let corner = [
                x + ((u * cos - w * sin) * 10.) as i32,
                z + ((w * cos + u * sin) * 10.) as i32,
            ];
            for j in 0..2 {
                lo[j] = lo[j].min(corner[j] - 1);
                hi[j] = hi[j].max(corner[j] + 1);
            }
        }
        reaches.push((lo, hi));
    }
    load(&fs::read(&args[4]).unwrap(), bay::kerbs);
    while let Some(id) = words.next() {
        let mut next = || words.next().expect("short reconstruction");
        let lot: [i32; 4] = std::array::from_fn(|_| next());
        let base = next();
        let low = std::array::from_fn(|_| next());
        let size = std::array::from_fn(|_| usize::try_from(next()).unwrap());
        assert!(
            size.iter().all(|s| *s > 0 && *s <= 1024 && *s % 16 == 0)
                && size.iter().product::<usize>() <= 64_000_000
        );
        let [nx, ny, nz] = size;
        let [ox, oy, oz] = low;
        assert!(lot[0] >= ox && lot[1] >= oz && lot[2] <= ox + nx as i32 && lot[3] <= oz + nz as i32);
        assert!(base >= oy && base < oy + ny as i32);
        for x in ox..ox + nx as i32 {
            for z in oz..oz + nz as i32 {
                assert!(
                    !reaches
                        .iter()
                        .any(|(lo, hi)| x >= lo[0] && x <= hi[0] && z >= lo[1] && z <= hi[1]),
                    "overlap with existing landmark"
                );
                let count = coverage.entry((x, z)).or_insert(0u8);
                *count += 1;
                assert!(*count <= 2, "three overlapping landmark boxes");
            }
        }
        let mut r = Region::new(low, size);
        let mut owns = vec![0; nx * nz];
        for _ in 0..next() {
            let (a, b, z) = (next(), next(), next());
            assert!(a >= lot[0] && a < b && b <= lot[2] && z >= lot[1] && z < lot[3]);
            for x in a..b {
                owns[(z - oz) as usize * nx + (x - ox) as usize] = OwnsCell {
                    mode: OWNS_ALL,
                    a_dm: 0,
                    b_dm: 0,
                }
                .pack();
            }
        }
        for _ in 0..next() {
            let (a, b, c, d, z, k) = (next(), next(), next(), next(), next(), u16::try_from(next()).unwrap());
            assert!(
                ox <= a
                    && a < b
                    && b <= ox + nx as i32
                    && oy <= c
                    && c < d
                    && d <= oy + ny as i32
                    && oz <= z
                    && z < oz + nz as i32
            );
            for y in c..d {
                let start = r.at((a - ox) as usize, (y - oy) as usize, (z - oz) as usize);
                r.cells[start..start + (b - a) as usize].fill(k);
            }
        }
        let walls = (0..next()).map(|_| std::array::from_fn(|_| next() as f32 / 10000.)).collect();
        for _ in 0..next() {
            let path = format!("{}/{}_{}.bay", args[5], next(), next());
            load(&fs::read(&path).expect(&path), bay::load);
        }
        let ground = seat(&mut r, &mut owns, lot, base, &mut claimed);
        let [a, b, c, d] = lot;
        let mut data = Vec::new();
        for z in b..d {
            let start = (z - oz) as usize * nx + (a - ox) as usize;
            data.extend_from_slice(&owns[start..start + (c - a) as usize]);
        }
        let pack = LandmarkPack {
            id: id as u32,
            flags: landmarks::FLAG_REPLACES_LOT,
            reach: [0., 0., 0., nx as f32 / 10., ny as f32 / 10., nz as f32 / 10.],
            night: [0.; 12],
            volumes: [1, 2, 4, 8, 16].map(|s| volume(&r, s)).into(),
            owns_grid: Some(Grid2D {
                u0_dm: a - ox,
                w0_dm: b - oz,
                step_dm: 1,
                nu: (c - a) as u32,
                nw: (d - b) as u32,
                data,
            }),
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            walls,
            decks: vec![],
        };
        verify(&LandmarkPack::decode_lnd1(&pack.encode_lnd1()).unwrap(), &r);
        assert!(!packs.iter().any(|p| p.id == pack.id));
        packs.push(pack);
        let mut audit = Vec::with_capacity(4 * ground.len() + 2 * r.cells.len());
        for v in ground {
            audit.extend(v.to_le_bytes());
        }
        for k in r.cells {
            audit.extend(k.to_le_bytes());
        }
        fs::write(dir.join(format!("{id}.cells")), audit).unwrap();
    }
    let wire = landmarks::encode_bundle(&packs);
    let decoded = landmarks::decode_any(&wire).unwrap();
    assert_eq!(decoded.len(), packs.len(), "LNDB limit exceeded");
    for (a, b) in packs.iter().zip(decoded) {
        assert!(a.encode_lnd1() == b.encode_lnd1(), "bundle changed landmark {}", a.id);
    }
    fs::write(dir.join("landmarks.bin"), wire).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use village_core::kinds::PLASTER;

    fn sample() -> (Region, LandmarkPack) {
        let mut r = Region::new([0; 3], [16; 3]);
        let at = r.at(15, 5, 10);
        r.cells[at] = kind(PLASTER, 18);
        let pack = LandmarkPack {
            id: 1,
            flags: 0,
            reach: [0., 0., 0., 1.6, 1.6, 1.6],
            night: [0.; 12],
            volumes: [1, 2, 4, 8, 16].map(|s| volume(&r, s)).into(),
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            walls: vec![],
            decks: vec![],
        };
        (r, pack)
    }

    #[test]
    fn thin_detail_survives_all_levels() {
        let (r, pack) = sample();
        let decoded = landmarks::decode_any(&landmarks::encode_bundle(&[pack])).unwrap();
        verify(&decoded[0], &r);
        for s in [1, 2, 4, 8, 16] {
            let v = decoded[0].volume_for_step(s as u16).unwrap();
            assert_eq!(v.sample_voxel(15 / s, 5 / s, 10 / s), kind(PLASTER, 18));
        }
    }

    #[test]
    #[should_panic(expected = "lost cell")]
    fn missing_cell_fails_round_trip() {
        let (mut r, pack) = sample();
        r.cells[0] = 1;
        verify(&pack, &r);
    }

    #[test]
    #[should_panic(expected = "hole at step 8")]
    fn missing_parent_rejected() {
        let (r, mut pack) = sample();
        pack.volumes[3] = volume(&Region::new([0; 3], [16; 3]), 8);
        verify(&pack, &r);
    }

    #[test]
    #[should_panic(expected = "overlap")]
    fn repeated_claim_rejected_even_for_owned_air() {
        let mut claims = HashSet::new();
        claim(&mut claims, 50, 20);
        claim(&mut claims, 50, 20);
    }
}
