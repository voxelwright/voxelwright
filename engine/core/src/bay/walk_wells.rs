//! Bed a tree well on the same pavement as a foot. Only its rim turns
//! with the curb. The surveyed stem, its lean and collision stay put.
use super::{Kerbs, PAVEMENT, Pack, STATE, STEPS, cos_sin_turns, pick, road};

// Same low word as the packed slope in street-trees.ts. A zero result
// means the terrain is missing. A bare tree has a valid, empty footprint.
const BARE: u64 = 1 << 30;
const SET: u64 = BARE | (1 << 29);

// TreeWire positions are already in pack coordinates. The high byte
// goes into the GPU instance's unused stem part index, leaving the wire,
// instance stride, bark colour and damage mask unchanged.
#[unsafe(no_mangle)]
pub extern "C" fn bay_tree_well(x: i32, z: i32, base: i32, radius32: i32) -> u64 {
    if x.unsigned_abs().max(z.unsigned_abs()) > 10_000_000 || !(0..=512).contains(&radius32) {
        return BARE;
    }
    STATE.with(|s| {
        let packs = s.packs.borrow();
        let Some(p) = pick(&packs, x, z, 1) else {
            return 0;
        };
        if p.gstep != 10 || p.tstep != 5 {
            return BARE;
        }
        let k = s.kerbs.borrow();
        let p0 = (x as f32 + 0.5, z as f32 + 0.5);
        let Some(hit) = k.signed_distance_within(p0.0, p0.1, 72.) else {
            return BARE;
        };
        let edge = hit.signed + p.return_offset(p0.0, p0.1, hit.signed);
        if edge < 6. || hit.d2 < 0.01 {
            return BARE;
        }
        // Square symmetry gives 1.4 degree precision in six bits.
        let nx = (p0.0 - hit.cx) / hit.signed;
        let nz = (p0.1 - hit.cz) / hit.signed;
        let yaw = ((-nx).atan2(nz) * (256. / std::f32::consts::TAU)).round() as i32 & 63;
        let (u, v) = cos_sin_turns(yaw as f32 / 256.);
        let radius = radius32 as f32 / 32.;
        let bed = Bed {
            x,
            z,
            u,
            v,
            nx,
            nz,
            edge,
            base: base as f32,
        };
        // Keep roots out of the masonry. Only use the largest form
        // on trees that actually need a wider opening.
        for (code, half) in [(3, 7.8), (2, 6.2), (1, 4.4)] {
            if code == 3 && radius <= 2.55 || radius + 1.0 > half * 0.78 || edge < half + 2. {
                continue;
            }
            if let Some(plane) = bed.fit(&packs, &k, half) {
                return plane | (((code << 6 | yaw) as u64) << 32);
            }
        }
        BARE
    })
}

struct Bed {
    x: i32,
    z: i32,
    u: f32,
    v: f32,
    nx: f32,
    nz: f32,
    edge: f32,
    base: f32,
}

impl Bed {
    fn fit(&self, packs: &[Pack], k: &Kerbs, half: f32) -> Option<u64> {
        let point = |a: f32, b: f32| {
            (
                self.x + (self.u * a - self.v * b).round() as i32,
                self.z + (self.v * a + self.u * b).round() as i32,
            )
        };
        let clear = |x, z| -> Option<()> {
            let p = pick(packs, x, z, 1)?;
            if p.gstep != 10 || p.curb_rise(x, z, 0.5, 0.5) < 1. {
                return None;
            }
            let side = p.resolve_kerb_global(k, x, z);
            let (c, _, _) = p.surface_with_kerbs(x, z, side);
            if c & (7 | STEPS) != PAVEMENT
                || side.is_some_and(|d| d < 1.5)
                || p.pw > 0 && p.in_building(x, z, 1.)
            {
                return None;
            }
            Some(())
        };
        // Do not close the last walking lane. Allow passage on the
        // curb side, or require a continuous metre behind the planter.
        if self.edge < half + 12. {
            for d in [half + 3., half + 10.] {
                for a in [-half, 0., half] {
                    clear(
                        self.x + (self.nx * d + self.nz * a).round() as i32,
                        self.z + (self.nz * d - self.nx * a).round() as i32,
                    )?;
                }
            }
        }
        // Test the whole rotated rim at 20 cm intervals, including its
        // corners. A stem in the planter's own soil is allowed.
        for sign in [-1., 1.] {
            let r = sign * (half + 0.5);
            let n = half.ceil() as i32;
            for i in 0..n {
                let t = r * (2. * i as f32 / n as f32 - 1.);
                let (x, z) = point(t, r);
                clear(x, z)?;
                let (x, z) = point(r, -t);
                clear(x, z)?;
            }
        }
        let p = pick(packs, self.x, self.z, 1)?;
        if p.pw > 0 {
            let patch = p.patch_at(self.x, self.z);
            if p.fixtures_near.get(patch).iter().any(|&i| {
                let [x, y, z, tx, top, tz, ..] = p.fixtures[i as usize];
                x == tx
                    && z == tz
                    && top - y >= 5
                    && ((x - self.x) as f32).hypot((z - self.z) as f32) < half * 1.42 + 2.
            }) || p.stems.get(patch).iter().any(|&i| {
                let [x, z, ..] = p.trunks[i as usize];
                (x, z) != (self.x, self.z)
                    && ((x - self.x) as f32).hypot((z - self.z) as f32) < half * 2.8
            }) {
                return None;
            }
        }
        // Fit four points on the actual contact spline. The centre and
        // corners bound the remaining lift on a vertical curve. Reject
        // a twisted bed instead of floating the low side above the slab.
        let h = |x, z| {
            let p = pick(packs, x, z, 1)?;
            road::surveyed([x, p.ground(x, z) + 1, z], 0.5, 0.5, road::PAVING).map(|a| a.0)
        };
        let span = (half * 0.75).round() as i32;
        let slope = |dx, dz| {
            let dh = h(self.x + dx, self.z + dz)? - h(self.x - dx, self.z - dz)?;
            let q = (dh * 512. / span as f32).round() as i32;
            (q.abs() <= 307).then_some(q)
        };
        let sx = slope(span, 0)?;
        let sz = slope(0, span)?;
        let mut lo = f32::MAX;
        let mut hi = f32::MIN;
        for a in [-half, 0., half] {
            for b in [-half, 0., half] {
                let (x, z) = point(a, b);
                let plane = (sx * (x - self.x) + sz * (z - self.z)) as f32 / 1024.;
                let dy = h(x, z)? - self.base - 2. - plane;
                lo = lo.min(dy);
                hi = hi.max(dy);
            }
        }
        if hi - lo > 0.45 || hi.abs() > 1.5 {
            return None;
        }
        let lift = ((hi - 0.06) * 32.).round() as i32;
        Some(SET | (sx as u64 & 1023) | ((sz as u64 & 1023) << 10) | ((lift as u64 & 511) << 20))
    }
}
