//! Private reconstruction baker driven by bay/recon/pack.mjs. Use the game's
//! own terrain, structural solver and codecs. Nothing here runs on the page.
#[path = "recon/frame.rs"]
mod frame;
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    io::{self, Read},
    path::Path,
};
use village_core::{
    bay,
    kinds::{CONCRETE, EARTH, GLASS, PLASTER, STEEL, WOOD, kind, material},
    landmarks::{self, Grid2D, LandmarkBrick, LandmarkPack, LandmarkVolume, OWNS_ABOVE, OWNS_ALL, OwnsCell},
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
                let brick = bricks
                    .entry([a, b, c].map(|i| (i / 4) as i32))
                    .or_insert([0; 64]);
                brick[LandmarkBrick::bit_index(a, b, c)] = best;
            }
        }
    }
    LandmarkVolume::from_bricks(step as u16, bricks)
}

/// For the two levels with close-up plaster relief, remember the exact cells
/// after seating. A bounding box or a wider plane would also clad neighbours.
/// Returns and recessed trim take the closest edge in their height interval.
fn plaster_finish(r: &Region, coarse: &LandmarkVolume, walls: &[[f32; 6]], tags: Vec<u8>) -> landmarks::WallFinish {
    let [nx, ny, nz] = r.size;
    let nearest = |x: f32, y: f32, z: f32| {
        let mut best = f32::INFINITY;
        let mut tag = 1;
        for (&[a, b, c, d, low, high], &finish) in walls.iter().zip(&tags) {
            if y < low || y >= high { continue; }
            let (u, v) = (c - a, d - b);
            let t = (((x - a) * u + (z - b) * v) / (u * u + v * v)).clamp(0., 1.);
            let (dx, dz) = (x - a - t * u, z - b - t * v);
            let dist = dx * dx + dz * dz;
            if dist < best {
                best = dist;
                tag = finish;
            }
        }
        tag
    };
    let mut runs = Vec::new();
    for level in 0..=1 {
        let step = 1 << level;
        let centre = |v: usize| (v as f32 + 0.5) * step as f32;
        for z in 0..nz / step {
            for x in 0..nx / step {
                let key = (x | z << 10 | level << 20) as u32;
                let mut start = 0;
                let mut last = None;
                for y in 0..=ny / step {
                    let k = if y == ny / step { 0 } else if level == 0 {
                        r.cells[r.at(x, y, z)]
                    } else {
                        coarse.sample_voxel(x as i32, y as i32, z as i32)
                    };
                    let tag = (material(k) == PLASTER).then(|| nearest(centre(x), centre(y), centre(z)));
                    if tag != last {
                        if let Some(f) = last {
                            runs.push([key, start | ((y - 1) as u32) << 10 | u32::from(f) << 20]);
                        }
                        start = y as u32;
                        last = tag;
                    }
                }
            }
        }
    }
    landmarks::WallFinish { tags, runs, ..Default::default() }
}

/// The columns that hold a cell in one of the building's own paints.
fn painted(r: &Region, paints: &[[u32; 2]]) -> Vec<[u32; 2]> {
    let [nx, ny, nz] = r.size;
    let own = |k: u16| bay::wall_paints::MATERIALS >> material(k) & 1 != 0 && paints.iter().any(|p| p[0] == u32::from(k >> 8));
    let mut columns = Vec::new();
    for z in 0..nz {
        for x in 0..nx {
            let mut at = (0..ny).filter(|&y| own(r.cells[r.at(x, y, z)]));
            if let Some(low) = at.next() {
                columns.push([(x | z << 10) as u32, (low | at.last().unwrap_or(low) << 10) as u32]);
            }
        }
    }
    columns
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
                assert_eq!(
                    v.sample_voxel(x as i32, y as i32, z as i32),
                    k,
                    "lost cell {x} {y} {z}"
                );
                for level in &levels[1..] {
                    let s = usize::from(level.step_dm);
                    let [i, j, k] = [x, y, z].map(|n| (n / s) as i32);
                    assert_ne!(
                        level.sample_voxel(i, j, k),
                        0,
                        "hole at step {s}: {x} {y} {z}"
                    );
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
    println!(
        "{}: {count} cells, {} bytes/core",
        pack.id,
        pack.heap_bytes()
    );
}

// A face neighbour, never the next row in memory.
fn neighbours(i: usize, [nx, ny, nz]: [usize; 3]) -> impl Iterator<Item = usize> {
    let layer = nx * nz;
    let (x, y, z) = (i % nx, i / layer, i % layer / nx);
    [
        (x > 0).then(|| i - 1),
        (x + 1 < nx).then(|| i + 1),
        (z > 0).then(|| i - nx),
        (z + 1 < nz).then(|| i + nx),
        (y > 0).then(|| i - layer),
        (y + 1 < ny).then(|| i + layer),
    ]
    .into_iter()
    .flatten()
}

// Authorised repairs must stay behind a closed surface. Flood from every
// edge of the isolated lot. Keep room surfaces and clear views through
// glass too, even for a deep, stepped front with no fitted wall plane.
fn outside(r: &Region) -> Vec<bool> {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let mut seen = vec![false; r.cells.len()];
    let mut queue = std::collections::VecDeque::new();
    for (i, &k) in r.cells.iter().enumerate() {
        if i < layer
            || i >= layer * (ny - 1)
            || i % nx == 0
            || i % nx == nx - 1
            || i % layer < nx
            || i % layer >= layer - nx
        {
            seen[i] = true;
            if k == 0 || material(k) == GLASS {
                queue.push_back(i);
            }
        }
    }
    while let Some(i) = queue.pop_front() {
        for j in neighbours(i, r.size) {
            if !seen[j] {
                seen[j] = true;
                if r.cells[j] == 0 || material(r.cells[j]) == GLASS {
                    queue.push_back(j);
                }
            }
        }
    }
    seen
}

fn buried(r: &Region, i: usize) -> bool {
    matches!(material(r.cells[i]), STEEL | CONCRETE | PLASTER | WOOD)
        && neighbours(i, r.size).count() == 6
        && neighbours(i, r.size)
            .all(|j| r.cells[j] != 0 && !matches!(material(r.cells[j]), GLASS | EARTH))
}

fn check_skin(before: &[u16], after: &[u16], seen: &[bool]) -> (usize, usize, usize, usize) {
    assert_eq!(before.len(), after.len());
    assert_eq!(before.len(), seen.len());
    let (mut checked, mut changed, mut extra, mut lost) = (0, 0, 0, 0);
    for (i, (&k, &got)) in before.iter().zip(after).enumerate() {
        if !seen[i] || material(k) == EARTH {
            continue;
        }
        if k == 0 {
            extra += usize::from(got != 0);
        } else {
            checked += 1;
            changed += usize::from(got != k && got != 0);
            lost += usize::from(got == 0);
        }
    }
    (checked, changed, extra, lost)
}

// A one-cell casing can touch a sloping bay only at a corner. The party
// wall trim may also have taken its backing. Fasten each such piece once,
// across at most two hidden cells. Never attach to terrain or extend the lot.
fn fasten(
    r: &mut Region,
    loose: &[bool],
    allowed: &dyn Fn(usize) -> bool,
    walls: &[[f32; 6]],
    guessed: &mut Vec<usize>,
) {
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let size = r.size;
    // Use the nearest wall at this storey. Its right normal points in.
    // A slanted casing may have backing along either horizontal axis.
    let covered = |i: usize, cells: &[u16]| {
        let (x, y, z) = (i % nx, i / layer, i % layer / nx);
        let mut best = f32::INFINITY;
        let mut normal = [0., 0.];
        for &[a, b, c, d, low, high] in walls {
            if (y as f32) < low || y as f32 >= high {
                continue;
            }
            let (u, v) = (c - a, d - b);
            let (dx, dz) = (x as f32 + 0.5 - a, z as f32 + 0.5 - b);
            let t = ((dx * u + dz * v) / (u * u + v * v)).clamp(0., 1.);
            let dist = (dx - u * t).hypot(dz - v * t);
            if dist < best {
                best = dist;
                let len = u.hypot(v);
                normal = [v / len, -u / len];
            }
        }
        [(normal[0], 1isize), (normal[1], nx as isize)]
            .into_iter()
            .any(|(n, stride)| {
                n.abs() >= 0.5
                    && (1..=5).any(|step| {
                        let j = i.wrapping_add_signed(-stride * n.signum() as isize * step);
                        j / layer == i / layer
                            && (stride != 1 || j / nx == i / nx)
                            && cells[j] != 0
                            && material(cells[j]) != EARTH
                    })
            })
    };
    let mut pending = loose.to_vec();
    for i in 0..pending.len() {
        if !pending[i] {
            continue;
        }
        let mut piece = vec![i];
        pending[i] = false;
        let mut supported = false;
        let mut at = 0;
        while at < piece.len() {
            let p = piece[at];
            for j in neighbours(p, size) {
                if pending[j] {
                    pending[j] = false;
                    piece.push(j);
                }
                if !loose[j] && r.cells[j] != 0 && j != p + layer {
                    supported = true;
                }
            }
            at += 1;
        }
        if supported {
            continue;
        }
        let held = |j: usize| !loose[j] && r.cells[j] != 0 && material(r.cells[j]) != EARTH;
        let hidden = |j: usize| r.cells[j] == 0 && allowed(j) && covered(j, &r.cells);
        let mut tie = None;
        for &p in &piece {
            for j in neighbours(p, size).filter(|&j| hidden(j)) {
                if neighbours(j, size).any(held) {
                    tie = Some((p, j, None));
                    break;
                }
                if let Some(k) =
                    neighbours(j, size).find(|&k| hidden(k) && neighbours(k, size).any(held))
                {
                    tie = Some((p, j, Some(k)));
                }
            }
            if matches!(tie, Some((_, _, None))) {
                break;
            }
            // A detached return can hang from the ledge above it, inside
            // their common outline, even where the intervening wall is gone.
            if tie.is_none()
                && covered(p, &r.cells)
                && p + 3 * layer < r.cells.len()
                && allowed(p + layer)
                && allowed(p + 2 * layer)
                && r.cells[p + layer] == 0
                && r.cells[p + 2 * layer] == 0
                && held(p + 3 * layer)
                && covered(p + 3 * layer, &r.cells)
            {
                tie = Some((p, p + layer, Some(p + 2 * layer)));
            }
        }
        if let Some((p, j, other)) = tie {
            for k in [Some(j), other].into_iter().flatten() {
                r.cells[k] = kind(STEEL, (r.cells[p] >> 8) as u8);
                guessed.push(k);
            }
        }
    }
}

// Relieve a pane or jamb by leaving a gap in the buried core above it.
// Keep a cut only if it frees more than the cut itself, and preserve the
// exposed material and every cell next to glass. The solver is authoritative.
fn relieve_load(r: &mut Region, loose: &mut Vec<bool>, guessed: &mut Vec<usize>, limit: usize) {
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let mut trials = 0;
    loop {
        let count = loose.iter().filter(|&&v| v).count();
        if count == 0 || trials >= limit {
            break;
        }
        let mut marked = vec![false; layer];
        let mut roots = Vec::new();
        for (i, &bad) in loose.iter().enumerate() {
            if bad && !marked[i % layer] {
                roots.push(i);
                marked[i % layer] = true;
            }
        }
        let mut options = Vec::new();
        // First try one narrow joint above the first tear in each column.
        for dy in [0, 2, 5, 10, 15, 20, 30, -2, -5, -10] {
            let mut cuts = vec![];
            for &i in &roots {
                let Some(start) = i.checked_add_signed(dy * layer as isize) else {
                    continue;
                };
                if start < layer || start >= r.cells.len() {
                    continue;
                }
                let up = (start..r.cells.len()).step_by(layer);
                let down = (start % layer..start + 1).step_by(layer).rev();
                if let Some(j) = if dy >= 0 {
                    up.take(12).find(|&j| buried(r, j))
                } else {
                    down.take(12).find(|&j| buried(r, j))
                } {
                    cuts.push(j)
                }
            }
            if !cuts.is_empty() {
                options.push(cuts)
            }
        }
        // A slab or a beam can bring the same load sideways.
        let mut planes = std::collections::BTreeMap::new();
        for &i in &roots {
            for j in (i..r.cells.len()).step_by(layer) {
                if loose[j] && buried(r, j) {
                    for key in [j / layer, j % nx, j % layer / nx].into_iter().enumerate() {
                        planes.entry(key).or_insert_with(Vec::new).push(j);
                    }
                }
            }
        }
        let mut more: Vec<_> = planes.into_values().collect();
        more.sort_by_key(|a| std::cmp::Reverse(a.len()));
        options.extend(more);
        let mut better = false;
        for alt in options {
            // Don't orphan the exposed tip of a fastener by cutting its only neighbour.
            let plan: std::collections::HashSet<_> = alt.iter().copied().collect();
            let alt: Vec<_> = alt
                .into_iter()
                .filter(|&j| {
                    neighbours(j, r.size).all(|p| {
                        neighbours(p, r.size).any(|q| r.cells[q] != 0 && !plan.contains(&q))
                    })
                })
                .collect();
            if alt.is_empty() {
                continue;
            }
            let take: Vec<_> = alt.iter().map(|&j| (j, r.cells[j])).collect();
            for &(j, _) in &take {
                r.cells[j] = 0
            }
            trials += 1;
            let solved = support::loose(r);
            let now = solved.iter().filter(|&&v| v).count();
            if now == 0 || now + take.len() + count / 20 < count {
                *loose = solved;
                guessed.extend(alt);
                better = true;
                break;
            }
            for (j, v) in take {
                r.cells[j] = v
            }
            if trials >= limit {
                break;
            }
        }
        if !better {
            break;
        }
    }
}

fn reinforce(
    r: &mut Region,
    seen: &[bool],
    allowed: &dyn Fn(usize) -> bool,
    walls: &[[f32; 6]],
    front: Option<&frame::Front>,
) {
    frame::distribute(r, seen);
    let mut loose = support::loose(r);
    if !loose.contains(&true) {
        return;
    }
    let mut changed = Vec::new();
    relieve_load(r, &mut loose, &mut changed, 20);
    if let Some(f) = front {
        f.finish(r, &loose, allowed);
    }
    fasten(r, &loose, &|i| !seen[i] && allowed(i), walls, &mut changed);
}

// A neighbouring building can hide a party wall. This only limits the
// surface audit. No cell from next door supports the isolated simulation.
fn party(r: &Region, allowed: &[bool], seen: &mut [bool]) -> Vec<(usize, [i32; 3])> {
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let mut covers = Vec::new();
    for (i, visible) in seen.iter_mut().enumerate() {
        if !*visible || matches!(material(r.cells[i]), 0 | EARTH | GLASS) {
            continue;
        }
        let start = covers.len();
        let closed = neighbours(i, r.size).all(|j| {
            if r.cells[j] != 0 && material(r.cells[j]) != GLASS {
                return true;
            }
            if allowed[j % layer] {
                return false;
            }
            let x = r.low[0] + (j % nx) as i32;
            let y = r.low[1] + (j / layer) as i32;
            let z = r.low[2] + (j % layer / nx) as i32;
            if bay::building_bounds(x, z).is_none()
                || matches!(material(bay::kind_single(x, y, z)), 0 | GLASS)
            {
                return false;
            }
            covers.push((i, [x, y, z]));
            true
        });
        if closed && covers.len() > start {
            *visible = false;
        } else {
            covers.truncate(start);
        }
    }
    covers
}

// The far end of an awning or a sign can outlast the columns that a
// neighbour's lot takes out of its middle. What touched a cut cell and now
// touches nothing that stands goes with the cut. A piece that came in loose
// stays, for the support check to refuse.
fn drop_orphans(r: &mut Region, before: &[u16]) -> usize {
    let layer = r.size[0] * r.size[2];
    let mut done = vec![false; r.cells.len()];
    let mut dropped = 0;
    for i in 0..r.cells.len() {
        if done[i] || r.cells[i] == 0 || material(r.cells[i]) == EARTH {
            continue;
        }
        let mut piece = vec![i];
        done[i] = true;
        let (mut at, mut stands, mut cut) = (0, i < layer, false);
        while at < piece.len() {
            for j in neighbours(piece[at], r.size) {
                if r.cells[j] == 0 {
                    cut |= before[j] != 0;
                } else if material(r.cells[j]) == EARTH {
                    stands = true;
                } else if !done[j] {
                    done[j] = true;
                    piece.push(j);
                }
            }
            at += 1;
        }
        if cut && !stands {
            dropped += piece.len();
            for p in piece {
                r.cells[p] = 0;
            }
        }
    }
    dropped
}

// Seat slabs on the surveyed grade. Ground is a temporary support anchor,
// never copied into a landmark. The original street owns it at runtime.
fn seat(
    r: &mut Region,
    owns: &mut [u32],
    lot: [i32; 4],
    base: i32,
    claimed: &mut HashSet<(i32, i32)>,
    doorways: &HashSet<usize>,
) -> (Vec<i32>, Vec<bool>) {
    let [ox, oy, oz] = r.low;
    let [nx, ny, nz] = r.size;
    let mut found = false;
    let mut ground = vec![0; nx * nz];
    let mut allowed = vec![false; nx * nz];
    let mut clipped = 0;
    let mut party = 0;
    let mut beside = 0;
    let mut lost = Vec::new();
    let before = r.cells.clone();
    for z in 0..nz {
        for x in 0..nx {
            let i = x + z * nx;
            let (wx, wz) = (ox + x as i32, oz + z as i32);
            let [class, surface, grade, _, _, _, _, ground_kind] = bay::street_probe(wx, wz);
            // Replacement air must not eat the pavement under a recess. The
            // generated wall hides this cap until the lot is replaced. Leave
            // the cap to the city so its quarter-cell ramp remains continuous.
            let paved = surface & 7 == 1;
            let raised = if owns[i] != 0 {
                paved && class & 16 == 0 // no unmodelled lidar mass
            } else {
                paved && i32::from(bay::kind_single(wx, grade + 1, wz)) == ground_kind
            };
            let g = grade + i32::from(raised);
            if raised && owns[i] != 0 {
                owns[i] = OwnsCell {
                    mode: OWNS_ABOVE,
                    a_dm: (g + 1 - oy).try_into().unwrap(),
                    b_dm: 0,
                }
                .pack();
            }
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
                    if oy + (y as i32) < base && footing && *k == 0 && !doorways.contains(&at) {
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
                } else if owns[i] == 0 && claimed.contains(&(wx, wz)) {
                    // In front of both walls, at the party line: trim of the next rebuilt front
                    // stands here. The first keeps the column, as a release building does above.
                    beside += 1;
                    for y in (g - oy + 1) as usize..ny {
                        let at = r.at(x, y, z);
                        party += usize::from(r.cells[at] != 0);
                        r.cells[at] = 0;
                    }
                    continue;
                }
                claim(claimed, wx, wz);
                allowed[i] = true;
            }
        }
    }
    assert!(found, "lot missing from release");
    let hanging = drop_orphans(r, &before);
    let kept = owns.iter().filter(|&&o| o != 0).count();
    let given = lost.len();
    assert!(
        given * 20 < kept,
        "a neighbour holds {given} of this plan's {} columns",
        given + kept
    );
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
        assert!(
            edge,
            "a neighbour cuts through the side wall at {} {}",
            ox + x,
            oz + z
        );
    }
    let solid = r
        .cells
        .iter()
        .filter(|&&k| k != 0 && material(k) != EARTH)
        .count();
    assert!(
        clipped * 3 < solid,
        "the ground buries {clipped} cells and leaves {solid}"
    );
    println!(
        "grade {}..{}, buried cells {clipped}, party wall trim {party}, columns left to a neighbour {given} of {}, trim columns left to the next front {beside}, cells the trim left hanging {hanging}",
        ground.iter().min().unwrap(),
        ground.iter().max().unwrap(),
        given + kept
    );
    // The audit asks for air over the plan's ground. It may not where a neighbour stands.
    for i in lost {
        ground[i] = i32::MAX;
    }
    (ground, allowed)
}

fn claim(claimed: &mut HashSet<(i32, i32)>, x: i32, z: i32) {
    assert!(claimed.insert((x, z)), "overlap at {x} {z}");
}

// The lowest loose cell of each column, in stable plan order. A detached
// part need not overload any member, so it has no holder to report.
fn loose_columns(mask: &[bool], nx: usize, nz: usize) -> BTreeMap<(usize, usize), usize> {
    let mut columns = BTreeMap::new();
    for (i, &loose) in mask.iter().enumerate() {
        if loose {
            columns.entry((i % nx, i / nx % nz)).or_insert(i / (nx * nz));
        }
    }
    columns
}

fn main() {
    let args: Vec<_> = env::args().collect();
    let dir = Path::new(&args[1]);
    load(&fs::read(&args[2]).unwrap(), bay::load_rules);
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let mut words = input
        .split_ascii_whitespace()
        .map(|w| w.parse::<i32>().unwrap());
    let mut packs = landmarks::decode_any(&fs::read(&args[3]).unwrap()).unwrap();
    let mut claimed = HashSet::new();
    let mut covers = HashSet::new();
    let mut owners = std::collections::HashMap::new();
    let mut reaches = Vec::new();
    // Match the renderer's landmark slots per column. Padded
    // boxes can intersect even when the actual occupied columns are disjoint.
    let mut coverage = std::collections::HashMap::new();
    for _ in 0..words.next().unwrap() {
        let id = words.next().unwrap() as u32;
        let (x, z, turn) = (
            words.next().unwrap(),
            words.next().unwrap(),
            words.next().unwrap(),
        );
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
    let mode = args.get(6).map(String::as_str).unwrap_or("");
    assert!(matches!(mode, "" | "--check-skin" | "--diagnose"));
    let mut rejected = 0;
    let installed = (mode == "--check-skin").then(|| {
        landmarks::decode_any(&fs::read(dir.join("dist/bay/landmarks.bin")).unwrap()).unwrap()
    });
    while let Some(id) = words.next() {
        let mut next = || words.next().expect("short reconstruction");
        let lot: [i32; 4] = std::array::from_fn(|_| next());
        let base = next();
        let inward = next();
        let slab = next();
        let low = std::array::from_fn(|_| next());
        let size = std::array::from_fn(|_| usize::try_from(next()).unwrap());
        assert!(
            size.iter().all(|s| *s > 0 && *s <= 1024 && *s % 16 == 0)
                && size.iter().product::<usize>() <= 64_000_000
        );
        let [nx, ny, nz] = size;
        let [ox, oy, oz] = low;
        assert!(
            lot[0] >= ox && lot[1] >= oz && lot[2] <= ox + nx as i32 && lot[3] <= oz + nz as i32
        );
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
                assert!(usize::from(*count) <= landmarks::MOST_A_COLUMN, "too many overlapping landmark boxes");
            }
        }
        let mut r = Region::new(low, size);
        let mut inferred = vec![false; r.cells.len()];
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
            let (a, b, c, d, z, code) = (next(), next(), next(), next(), next(), next());
            assert!((0..1 << 17).contains(&code));
            let k = code as u16;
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
                inferred[start..start + (b - a) as usize].fill(code >> 16 != 0);
            }
        }
        let mut doorways = HashSet::new();
        for _ in 0..next() {
            let (x, z, bottom, top) = (next() - ox, next() - oz, next() - oy, next() - oy);
            assert!((0..nx as i32).contains(&x) && (0..nz as i32).contains(&z));
            assert!(0 <= bottom && bottom < top && top <= ny as i32);
            for y in bottom..top {
                doorways.insert(r.at(x as usize, y as usize, z as usize));
            }
        }
        let mut supports = Vec::new();
        for _ in 0..next() {
            let (x, y, z, k) = (
                next() - ox,
                next() - oy,
                next() - oz,
                u16::try_from(next()).unwrap(),
            );
            if (0..nx as i32).contains(&x)
                && (0..ny as i32).contains(&y)
                && (0..nz as i32).contains(&z)
            {
                supports.push((r.at(x as usize, y as usize, z as usize), k));
            }
        }
        let walls: Vec<_> = (0..next())
            .map(|_| std::array::from_fn(|_| next() as f32 / 10000.))
            .collect();
        for _ in 0..next() {
            let path = format!("{}/{}_{}.bay", args[5], next(), next());
            load(&fs::read(&path).expect(&path), bay::load);
        }
        assert_eq!(next() as usize, walls.len(), "one finish per wall");
        let tags = walls.iter().map(|_| {
            let tag = next();
            assert!((0..=3).contains(&tag), "unknown wall finish");
            tag as u8
        }).collect();
        let paints: Vec<[u32; 2]> = (0..next()).map(|_| [next() as u32, next() as u32]).collect();
        let (ground, allowed) = seat(&mut r, &mut owns, lot, base, &mut claimed, &doorways);
        let layer = nx * nz;
        assert!(matches!(inward, -2 | -1 | 1 | 2) && slab > base && slab <= oy + ny as i32);
        let can_fill = |i: usize| allowed[i % layer] && !doorways.contains(&i);
        let original = r.cells.clone();
        let front = frame::Front::new(&r, inward);
        let posts = front.posts(
            &r,
            (base - oy) as usize,
            (slab - oy) as usize,
            &can_fill,
        );
        posts.place(&mut r);
        let mut seen = outside(&r);
        party(&r, &allowed, &mut seen);
        let mut reference = Region::new(low, size);
        reference.cells.copy_from_slice(&r.cells);
        let mut loose = 0;
        if mode != "--diagnose" {
            for (i, &used) in allowed.iter().enumerate() {
                if used {
                    owners.insert(
                        (ox + (i % nx) as i32, oz + (i / nx) as i32),
                        (id as u32, low),
                    );
                }
            }
        }
        if let Some(packs) = &installed {
            let pack = packs.iter().find(|p| p.id == id as u32).unwrap();
            let fine = pack.volume_for_step(1).unwrap();
            assert_eq!(fine.step_dm, 1);
            r.cells.fill(0);
            for y in (0..ny).step_by(4) {
                for z in (0..nz).step_by(4) {
                    for x in (0..nx).step_by(4) {
                        let key =
                            landmarks::pack_brick_key(x as i32 / 4, y as i32 / 4, z as i32 / 4)
                                .unwrap();
                        let Ok(n) = fine.bricks.binary_search_by_key(&key, |b| b.key) else {
                            continue;
                        };
                        let b = fine.bricks[n];
                        for j in y..y + 4 {
                            for w in z..z + 4 {
                                let a = r.at(x, j, w);
                                for u in 0..4 {
                                    r.cells[a + u] = b.sample(&fine.pool, u, j, w);
                                }
                            }
                        }
                    }
                }
            }
        } else {
            reinforce(&mut r, &seen, &can_fill, &walls, Some(&front));
            let mask = support::loose(&r);
            loose = mask.iter().filter(|&&l| l).count();
            if mode == "--diagnose" && loose > 0 {
                for ((x, z), y) in loose_columns(&mask, nx, nz) {
                    println!("loose {id} {} {} {}", ox + x as i32, oy + y as i32, oz + z as i32);
                }
            }
            drop(mask);
            if loose == 0 {
                posts.align(&mut r, &reference);
            }
            if loose > 0 {
                for b in support::overloads(&r).unwrap_or_default() {
                    let i = b.holder;
                    let limit = b.limit(&r);
                    println!(
                        "overload {id} {} {} {} load {} limit {limit}",
                        ox + (i % nx) as i32,
                        oy + (i / layer) as i32,
                        oz + (i % layer / nx) as i32,
                        b.load
                    );
                }
            }
        }
        let open = posts.audit(&mut reference, &r.cells);
        seen = outside(&reference);
        let party_cells = party(&reference, &allowed, &mut seen);
        let (visible, posts) = front.pavement(&r, (base - oy) as usize, &inferred, &original);
        println!("pavement {id} visible guessed through glass {visible} including post cells {posts} open posts {open}");
        for (i, p) in party_cells {
            if reference.cells[i] != r.cells[i] {
                covers.insert(p);
            }
        }
        front.match_finish(&mut reference, &r.cells, &can_fill);
        let (checked, changed, extra, lost) = check_skin(&reference.cells, &r.cells, &seen);
        let guessed: Vec<_> = original
            .iter()
            .zip(&r.cells)
            .enumerate()
            .filter_map(|(i, (a, b))| (a != b && material(*a) != EARTH).then_some(i))
            .collect();
        for (i, k) in r.cells.iter_mut().enumerate() {
            if material(original[i]) == EARTH {
                *k = 0;
            }
        }
        let solid = r.cells.iter().filter(|&&k| k != 0).count();
        let skin =
            format!("skin {id} checked {checked} changed {changed} extra {extra} missing {lost}");
        if installed.is_some() {
            println!("{skin}");
        } else {
            println!("{skin} loose {loose} repairs {} of {solid}", guessed.len());
        }
        if changed + extra + lost + loose != 0 || guessed.len() * 100 >= solid {
            rejected += 1;
            continue;
        }
        if !mode.is_empty() {
            continue;
        }
        fs::write(
            dir.join(format!("{id}.guessed.json")),
            format!("{guessed:?}"),
        )
        .unwrap();
        let [a, b, c, d] = lot;
        let mut data = Vec::new();
        for z in b..d {
            let start = (z - oz) as usize * nx + (a - ox) as usize;
            data.extend_from_slice(&owns[start..start + (c - a) as usize]);
        }
        let volumes = [1, 2, 4, 8, 16].map(|s| volume(&r, s));
        let mut finish = plaster_finish(&r, &volumes[1], &walls, tags);
        finish.columns = painted(&r, &paints);
        finish.paints = paints;
        let pack = LandmarkPack {
            id: id as u32,
            flags: landmarks::FLAG_REPLACES_LOT,
            reach: [
                0.,
                0.,
                0.,
                nx as f32 / 10.,
                ny as f32 / 10.,
                nz as f32 / 10.,
            ],
            night: [0.; 12],
            volumes: volumes.into(),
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
            finish,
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
    assert_eq!(rejected, 0, "rejected reconstructions");
    // The neighbour may also have been replaced in this same bundle.
    // Recheck every relied-upon cover against the actual fine brick.
    for [x, y, z] in covers {
        if let Some(&(id, [ox, oy, oz])) = owners.get(&(x, z)) {
            let p = installed
                .as_ref()
                .unwrap_or(&packs)
                .iter()
                .find(|p| p.id == id)
                .unwrap();
            let v = p.volume_for_step(1).unwrap();
            assert!(
                !matches!(material(v.sample_voxel(x - ox, y - oy, z - oz)), 0 | GLASS),
                "open party wall at {x} {y} {z}"
            );
        }
    }
    if !mode.is_empty() {
        return;
    }
    fs::write(dir.join("paint-words"), bay::wall_paints::room(packs.iter()).to_string()).unwrap();
    let words = 1 + packs.iter().map(LandmarkPack::finish_field_words).sum::<usize>();
    fs::write(dir.join("finish-words"), words.to_string()).unwrap();
    let wire = landmarks::encode_bundle(&packs);
    let decoded = landmarks::decode_any(&wire).unwrap();
    assert_eq!(decoded.len(), packs.len(), "LNDB limit exceeded");
    for (a, b) in packs.iter().zip(decoded) {
        assert!(
            a.encode_lnd1() == b.encode_lnd1(),
            "bundle changed landmark {}",
            a.id
        );
    }
    fs::write(dir.join("landmarks.bin"), wire).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finishes_cover_only_plaster_including_returns_and_coarse_cells() {
        let mut r = Region::new([0; 3], [16; 3]);
        for (x, tint) in [(0, 5), (4, 153), (8, 23)] {
            for y in 0..12 {
                let i = r.at(x, y, 5);
                r.cells[i] = kind(if y == 3 { GLASS } else { PLASTER }, tint);
            }
        }
        let walls = [[0., 0., 10., 0., 0., 6.], [0., 0., 10., 0., 6., 12.]];
        let f = plaster_finish(&r, &volume(&r, 2), &walls, vec![1, 2]);
        assert_eq!(f.runs.len(), 15);
        for x in [0, 4, 8] {
            let key = x | 5 << 10;
            assert!(f.runs.contains(&[key, 2 << 10 | 1 << 20]));
            assert!(f.runs.contains(&[key, 4 | 5 << 10 | 1 << 20]));
            assert!(f.runs.contains(&[key, 6 | 11 << 10 | 2 << 20]));
            let parent = (x / 2) | 2 << 10 | 1 << 20;
            assert!(f.runs.contains(&[parent, 2 << 10 | 1 << 20]));
            assert!(f.runs.contains(&[parent, 3 | 5 << 10 | 2 << 20]));
        }
    }

    #[test]
    fn glazed_shop_and_recessed_door_under_a_tall_wall() {
        let mut r = Region::new([0; 3], [64, 176, 48]);
        let layer = 64 * 48;
        r.cells[..layer].fill(EARTH.into());
        let glass = kind(GLASS, 242);
        // A bay projects over a display and door. The steel header has
        // depth to leave clearance over the pane, and posts at its sides.
        for x in 6..58 {
            for y in 1..25 {
                let door = (42..52).contains(&x);
                let at = r.at(x, y, if door { 36 } else { 30 });
                r.cells[at] = if (10..40).contains(&x) && x != 24 && y > 3 && y < 24 {
                    glass
                } else {
                    kind(STEEL, 4)
                };
            }
            for y in 25..160 {
                for z in (if x == 25 { 6 } else { 29 })..32 {
                    let at = r.at(x, y, z);
                    r.cells[at] = if y < 29 {
                        kind(STEEL, 4)
                    } else {
                        kind(PLASTER, 7)
                    };
                }
            }
        }
        assert!(support::loose(&r).contains(&true));
        let seen = outside(&r);
        let before = r.cells.clone();
        reinforce(&mut r, &seen, &|_| true, &[], None);
        assert_ne!(before, r.cells);
        assert!(!support::loose(&r).contains(&true));
        for y in 4..24 {
            for x in 10..40 {
                assert_eq!(
                    r.cells[r.at(x, y, 30)],
                    if x == 24 { kind(STEEL, 4) } else { glass }
                );
            }
            for x in 42..52 {
                for z in 30..36 {
                    assert_eq!(r.cells[r.at(x, y, z)], 0);
                }
            }
        }
    }

    #[test]
    fn a_corner_contact_needs_a_tie_behind_the_trim() {
        let mut r = Region::new([0; 3], [16; 3]);
        r.cells[..256].fill(EARTH.into());
        for y in 1..14 {
            for z in 4..14 {
                let at = r.at(9, y, z);
                r.cells[at] = kind(PLASTER, 6);
            }
        }
        let trim = r.at(8, 10, 3);
        r.cells[trim] = kind(PLASTER, 9);
        let loose = support::loose(&r);
        assert!(loose[trim]);
        let walls = [[9., 0., 9., 16., 0., 16.]];
        // If the gap is part of a doorway the tie must stay out of it.
        fasten(&mut r, &loose, &|i| i != trim + 1, &walls, &mut Vec::new());
        assert_eq!(r.cells[trim + 1], 0);
        // There is no legal tie. Its side would show from outside.
        let seen = outside(&r);
        let before = r.cells.clone();
        reinforce(&mut r, &seen, &|_| true, &walls, None);
        assert_eq!(before, r.cells);
        assert!(support::loose(&r)[trim]);
        assert_eq!(r.cells[trim + 1], 0);
        assert_eq!(r.cells[trim], kind(PLASTER, 9));
    }

    #[test]
    fn what_a_trim_leaves_hanging_goes_with_it() {
        let mut r = Region::new([0; 3], [32, 16, 16]);
        r.cells[..512].fill(EARTH.into());
        let awning = kind(village_core::kinds::WOOD, 3);
        for x in 2..30 {
            for (y, z) in [(8, 4), (9, 4), (9, 5), (9, 6)] {
                let i = r.at(x, y, z);
                r.cells[i] = awning;
            }
        }
        for x in 2..12 {
            for y in 1..14 {
                let i = r.at(x, y, 7);
                r.cells[i] = kind(PLASTER, 9);
            }
        }
        // Loose from the start, and beside no cut: not ours to hide.
        let stray = r.at(28, 13, 12);
        r.cells[stray] = kind(PLASTER, 9);
        let before = r.cells.clone();
        assert_eq!(drop_orphans(&mut r, &before), 0);
        assert!(r.cells == before);
        for x in 14..20 {
            for (y, z) in [(8, 4), (9, 4), (9, 5), (9, 6)] {
                let i = r.at(x, y, z);
                r.cells[i] = 0;
            }
        }
        assert_eq!(drop_orphans(&mut r, &before), 10 * 4);
        assert_eq!(r.cells[r.at(25, 9, 5)], 0);
        assert_eq!(r.cells[r.at(5, 9, 5)], awning);
        assert_eq!(r.cells[stray], kind(PLASTER, 9));
    }

    #[test]
    fn floating_wall_is_refused() {
        let mut r = Region::new([0; 3], [32; 3]);
        r.cells[..1024].fill(EARTH.into());
        for y in 5..27 {
            let start = r.at(5, y, 10);
            r.cells[start..start + 20].fill(kind(PLASTER, 4));
        }
        let seen = outside(&r);
        reinforce(
            &mut r,
            &seen,
            &|_| true,
            &[[10., 0., 10., 32., 0., 32.]],
            None,
        );
        assert!(support::loose(&r).contains(&true));
    }

    #[test]
    fn reads_full_material_on_the_face_and_in_the_first_room() {
        let mut r = Region::new([0; 3], [24; 3]);
        for x in 2..22 {
            for z in 2..22 {
                for y in 2..22 {
                    if x < 5 || x > 18 || z < 5 || z > 18 || y < 5 || y > 18 {
                        let i = r.at(x, y, z);
                        r.cells[i] = kind(PLASTER, 7);
                    }
                }
            }
        }
        for x in 2..5 {
            let i = r.at(x, 10, 10);
            r.cells[i] = kind(GLASS, 242);
        }
        let seen = outside(&r);
        let mut after = r.cells.clone();
        after[r.at(8, 10, 3)] = kind(STEEL, 7); // buried
        let (n, a, b, c) = check_skin(&r.cells, &after, &seen);
        assert_eq!((a, b, c), (0, 0, 0));
        after[r.at(8, 10, 2)] = kind(STEEL, 7); // side
        after[r.at(2, 10, 11)] = kind(STEEL, 7); // jamb
        after[r.at(19, 10, 10)] = kind(PLASTER, 8); // tint through glass
        after[r.at(5, 10, 10)] = kind(STEEL, 7); // extra behind glass
        after[r.at(2, 10, 10)] = 0;
        assert_eq!(check_skin(&r.cells, &after, &seen), (n, 3, 1, 1));
    }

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
            finish: Default::default(),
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

    #[test]
    fn loose_columns_start_at_the_lowest_failure() {
        let mut mask = [false; 24];
        for i in [1, 5, 11, 15, 22] {
            mask[i] = true;
        }
        assert_eq!(
            loose_columns(&mask, 3, 2).into_iter().collect::<Vec<_>>(),
            [((0, 1), 2), ((1, 0), 0), ((1, 1), 3), ((2, 1), 0)]
        );
    }
}
