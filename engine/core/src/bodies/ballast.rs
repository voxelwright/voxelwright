//! What a car weighs and where it carries it (#1149).
//!
//! A car is drawn as a hollow shell of 10 cm cells. Weighed cell by cell, a shell carries as much of its mass in its
//! roof and pillars as in its floor, and has nothing where a real car has most of it: the engine, the drivetrain, the
//! floorpan, the fuel. Its middle of mass sat high and its balance front to back fell wherever the sculpt put its
//! cells, so its roll, pitch and dive were accidents of drawing.
//!
//! A car's maker may tell it its mass, its middle of mass and its moments of inertia, intact (`Bodies::set_mass_spec`).
//! These are not pinned to the body as numbers: they are fitted as a weight over its own cells, a density that
//! rises linearly towards where its mass is (`Ballast::weight`), and two factors over the whole (`mass_scale`) and each
//! axis's moment (`turn_scale`). Its cells are weighed with that weight from then on (`carve::rebuild_physics`), so a
//! cut that takes away its heavy low front shifts its middle back and up, and a slice keeps the weight of the cells
//! it took. Whole, it weighs what it was told.
//!
//! Not kept: a piece's share of the told moments. `turn_scale` scales each piece's moments about its own middle, not
//! its offset from the car's, so pieces cut from a spinning car carry less of its angular momentum than it had (a
//! carve already gives each piece the car's spin rather than its share of the momentum). Bounded by `TURN_SCALE`.
use super::*;

/// The least a cell weighs against its material, wherever the fitted weight would have it weigh less: a roof is light,
/// not nothing.
const LIGHTEST: f32 = 0.08;
/// How far a factor fitted to an axis's moment may go (`turn_scale`): beyond this, the cells are not that car.
const TURN_SCALE: (f32, f32) = (0.2, 5.0);
/// How many times the weight is fitted again for the cells held at `LIGHTEST` (each a weighing of the car).
const FIT_ROUNDS: usize = 16;
/// The heaviest a cell may weigh against its material under the fitted weight: a middle no weight within this
/// reaches is come as near to as it allows (a cell of engine block or axle against one of a car's skin).
const HEAVIEST: f32 = 12.0;
/// What a whole vehicle may be told it weighs (kg), and the largest moment (kg·m²): a bicycle to a loaded truck.
const MASS: (f32, f32) = (5.0, 60_000.0);
const MOMENT_MOST: f32 = 1.0e6;
/// One kg·m² in the engine's units (kg·cell², a cell 0.1 m).
pub const KG_M2: f32 = 100.0;

/// A weight over a car's cells (see the module).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ballast {
    /// How much heavier a cell is for each cell it lies along each axis from `at` (a cell at `at` weighs its material).
    grad: V,
    /// Where the weight is one: its world low corner when it was fitted (`Body::born` then), and a place counted
    /// from there.
    corner: [i32; 3],
    at: V,
    /// The whole's mass, and each of its own axes' moments, against what its weighted cells give.
    mass_scale: f32,
    turn_scale: V,
    /// Whether its maker told its mass, and not only where that is.
    pub(super) weighed: bool,
}

impl Ballast {
    /// The weight of the cell whose middle is at `p` in a body's grid, whose low corner is now `born`.
    #[inline]
    fn weight_at(&self, p: V, shift: V) -> f32 {
        (1.0 + dot(self.grad, sub(add(p, shift), self.at))).max(LIGHTEST)
    }

    /// From a body's own grid to the frame the weight was fitted in.
    #[inline]
    fn shift(&self, born: [i32; 3]) -> V {
        [0, 1, 2].map(|a| (born[a] - self.corner[a]) as f32)
    }
}

/// What a body's cells weigh, as `rebuild_physics` and `Body::new` read them: count, materials, mass, middle of mass
/// (in its grid) and inertia about it (kg·cell²), each cell weighed by its material and by `ballast` when it has one.
pub(super) struct Weighed {
    pub count: usize,
    pub mats: [u32; 16],
    pub mass: f32,
    pub com: V,
    pub inertia: [V; 3],
}

/// Weighs a grid of cells (laid out as a body's are), with a car's weight over them if it has one.
pub(super) fn weigh(cells: &[Kind], size: [usize; 3], born: [i32; 3], ballast: Option<&Ballast>) -> Weighed {
    let [sx, sy, sz] = size;
    let shift = ballast.map_or([0.0; 3], |b| b.shift(born));
    let w = |p: V| ballast.map_or(1.0, |b| b.weight_at(p, shift));
    let mut mats = [0u32; 16];
    let (mut count, mut mass, mut sum) = (0usize, 0.0f32, [0.0f32; 3]);
    for y in 0..sy {
        for z in 0..sz {
            let row = sx * (z + sz * y);
            for x in 0..sx {
                let k = cells[row + x];
                if k == 0 {
                    continue;
                }
                let mat = material(k) & 15;
                mats[mat as usize] += 1;
                let p = [x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5];
                let m = weighs(mat) * w(p);
                mass += m;
                sum = add(sum, scale(p, m));
                count += 1;
            }
        }
    }
    let com = if mass > 0.0 { scale(sum, 1.0 / mass) } else { [0.0; 3] };
    let mut inertia = [[0.0f32; 3]; 3];
    for y in 0..sy {
        for z in 0..sz {
            let row = sx * (z + sz * y);
            for x in 0..sx {
                let k = cells[row + x];
                if k == 0 {
                    continue;
                }
                let p = [x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5];
                let m = weighs(material(k) & 15) * w(p);
                let r = sub(p, com);
                let rr = dot(r, r);
                for a in 0..3 {
                    for c in 0..3 {
                        inertia[a][c] += m * (if a == c { rr + 1.0 / 6.0 } else { 0.0 } - r[a] * r[c]);
                    }
                }
            }
        }
    }
    if let Some(b) = ballast {
        // The whole's mass and each axis's moment, as fitted: `D I D` keeps the tensor symmetric and positive.
        mass *= b.mass_scale;
        let d = b.turn_scale.map(f32::sqrt);
        for a in 0..3 {
            for c in 0..3 {
                inertia[a][c] *= b.mass_scale * d[a] * d[c];
            }
        }
    }
    Weighed { count, mats, mass, com, inertia }
}

/// The eight corners of a grid's box: a linear weight is heaviest at one of them.
fn corners_of(size: [usize; 3]) -> [V; 8] {
    std::array::from_fn(|k| [0, 1, 2].map(|a| if k >> a & 1 == 1 { size[a] as f32 } else { 0.0 }))
}

/// A car's intact mass properties as its maker tells them: mass (kg), middle of mass (in its grid's cells, as its
/// feet are), and the moment about each of its own axes through that middle (kg·m²). Any left out (`None`) is what
/// its cells give. `front` is the share of its weight its front axle carries (#2017): where its middle lies between its
/// axles, its height and side left as its cells give them. A `com` wins over it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MassSpec {
    pub mass: Option<f32>,
    pub com: Option<V>,
    pub moments: Option<V>,
    pub front: Option<f32>,
}

/// Fits a weight over a whole body's cells so that, weighed with it, it has `spec`'s mass, middle and moments (as
/// near as its cells allow: a middle outside it is brought inside, and a moment no weighting of its cells comes near
/// is held at `TURN_SCALE`). None if it has no cells.
pub(super) fn fit(cells: &[Kind], size: [usize; 3], born: [i32; 3], spec: MassSpec) -> Option<Ballast> {
    let plain = weigh(cells, size, born, None);
    if plain.count == 0 || plain.mass <= 0.0 {
        return None;
    }
    // The middle it is told, kept a cell inside its box.
    let target = spec.com.map(|c| [0, 1, 2].map(|a| c[a].clamp(1.0f32.min(size[a] as f32 * 0.5), (size[a] as f32 - 1.0).max(size[a] as f32 * 0.5)))).unwrap_or(plain.com);
    // A linear weight `1 + g·(p - c0)` moves the middle by `J g`, `J` the second moment of the cells whose weight is
    // not held at `LIGHTEST` about the middle, over the mass: solved by Newton's method, the held cells changing.
    let mut b = Ballast { grad: [0.0; 3], corner: born, at: plain.com, mass_scale: 1.0, turn_scale: [1.0; 3], weighed: false };
    for _ in 0..FIT_ROUNDS {
        let (mut mass, mut sum) = (0.0f32, [0.0f32; 3]);
        let mut each = Vec::with_capacity(plain.count);
        for y in 0..size[1] {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    let k = cells[x + size[0] * (z + size[2] * y)];
                    if k == 0 {
                        continue;
                    }
                    let p = [x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5];
                    let m0 = weighs(material(k) & 15);
                    let w = b.weight_at(p, [0.0; 3]);
                    mass += m0 * w;
                    sum = add(sum, scale(p, m0 * w));
                    each.push((p, if w > LIGHTEST { m0 } else { 0.0 }));
                }
            }
        }
        let com = scale(sum, 1.0 / mass);
        let miss = sub(target, com);
        if dot(miss, miss) < 1e-6 {
            break;
        }
        let mut j = [[0.0f32; 3]; 3];
        for (p, m0) in each {
            let (r, d) = (sub(p, com), sub(p, b.at));
            for a in 0..3 {
                for c in 0..3 {
                    j[a][c] += m0 * r[a] * d[c] / mass;
                }
            }
        }
        // Damped (a ridge on the diagonal, as Levenberg's): a flat body has no second moment along its thin axis, and
        // cells along one line have none across it. Undamped, `invert` takes the singular `J` for none and the fit
        // stood still; damped, it moves the middle along the ways its cells can carry it.
        let ridge = 1e-2 * (j[0][0] + j[1][1] + j[2][2]) / 3.0 + 1e-3;
        for a in 0..3 {
            j[a][a] += ridge;
        }
        let before = b.grad;
        b.grad = add(b.grad, mul(&invert(&j), miss));
        // Damped: no cell heavier than `HEAVIEST`. A middle out of reach stops where the weight can take it.
        let heaviest = corners_of(size).map(|p| 1.0 + dot(b.grad, sub(p, b.at))).into_iter().fold(1.0f32, f32::max);
        if !heaviest.is_finite() || heaviest > HEAVIEST {
            let k = if heaviest.is_finite() { (HEAVIEST - 1.0) / (heaviest - 1.0) } else { 0.0 };
            b.grad = scale(b.grad, k);
            if b.grad == before || dot(sub(b.grad, before), sub(b.grad, before)) < 1e-12 {
                break;
            }
        }
    }
    let weighed = weigh(cells, size, born, Some(&b));
    // Told no mass, it keeps what its cells weigh by their materials: the weight moves its mass, it does not add to it.
    let told = spec.mass.filter(|m| m.is_finite() && *m > 0.0);
    b.weighed = told.is_some();
    b.mass_scale = told.map_or(plain.mass, |m| m.clamp(MASS.0, MASS.1)) / weighed.mass;
    if let Some(moments) = spec.moments {
        for a in 0..3 {
            let have = weighed.inertia[a][a] * b.mass_scale;
            let want = moments[a].clamp(0.0, MOMENT_MOST) * KG_M2;
            if want.is_finite() && want > 0.0 && have > 0.0 {
                b.turn_scale[a] = (want / have).clamp(TURN_SCALE.0, TURN_SCALE.1);
            }
        }
    }
    Some(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::{OWN, STEEL, kind};

    fn shell(size: [usize; 3]) -> Vec<Kind> {
        let mut cells = vec![0; size[0] * size[1] * size[2]];
        for y in 0..size[1] {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    if x == 0 || y == 0 || z == 0 || x == size[0] - 1 || y == size[1] - 1 || z == size[2] - 1 {
                        cells[x + size[0] * (z + size[2] * y)] = kind(STEEL, OWN);
                    }
                }
            }
        }
        cells
    }

    #[test]
    fn a_fitted_weight_gives_the_told_mass_middle_and_moments() {
        let size = [40, 14, 18];
        let cells = shell(size);
        let spec = MassSpec { mass: Some(1400.0), com: Some([22.0, 4.5, 9.0]), moments: Some([450.0, 2300.0, 2100.0]), ..Default::default() };
        let b = fit(&cells, size, [100, 50, 200], spec).unwrap();
        let w = weigh(&cells, size, [100, 50, 200], Some(&b));
        assert!((w.mass - 1400.0).abs() < 1.0, "mass {}", w.mass);
        for a in 0..3 {
            assert!((w.com[a] - spec.com.unwrap()[a]).abs() < 0.05, "middle {:?}", w.com);
            let want = spec.moments.unwrap()[a] * KG_M2;
            assert!((w.inertia[a][a] - want).abs() < want * 0.01, "moment {a}: {} against {want}", w.inertia[a][a]);
        }
    }

    #[test]
    fn a_weight_follows_its_cells_wherever_their_grid_is_cut_from() {
        // The same cells weighed in a grid cropped from the first (its corner moved) weigh the same at the same places.
        let size = [40, 14, 18];
        let cells = shell(size);
        let born = [100, 50, 200];
        let b = fit(&cells, size, born, MassSpec { com: Some([10.0, 4.0, 9.0]), ..Default::default() }).unwrap();
        let p = [12.5, 3.5, 7.5];
        let lo = [2, 1, 3];
        let cropped_born = [born[0] + 2, born[1] + 1, born[2] + 3];
        let q = [p[0] - lo[0] as f32, p[1] - lo[1] as f32, p[2] - lo[2] as f32];
        assert!((b.weight_at(p, b.shift(born)) - b.weight_at(q, b.shift(cropped_born))).abs() < 1e-5);
    }

    #[test]
    fn a_middle_told_without_a_mass_keeps_the_mass_its_cells_weigh() {
        let size = [48, 16, 22];
        let cells = shell(size);
        let plain = weigh(&cells, size, [0; 3], None);
        let b = fit(&cells, size, [0; 3], MassSpec { com: Some([26.0, 3.0, 11.0]), ..Default::default() }).unwrap();
        let w = weigh(&cells, size, [0; 3], Some(&b));
        assert!((w.mass - plain.mass).abs() < plain.mass * 1e-3, "{} against {}", w.mass, plain.mass);
    }

    #[test]
    fn a_middle_out_of_reach_or_a_mass_past_any_car_stays_a_body_the_solver_can_step() {
        // Review of #1149: an undamped fit blew the weight up to 1e11 for a middle a cell over the floor, and a mass of
        // 1e36 made its inertia infinite. Each is held: no cell heavier than `HEAVIEST` against the lightest, and a
        // mass inside `MASS`.
        let size = [48, 16, 22];
        let cells = shell(size);
        for spec in [
            MassSpec { com: Some([40.0, 1.0, 11.0]), ..Default::default() },
            MassSpec { mass: Some(1500.0), com: Some([26.0, 2.0, 11.0]), ..Default::default() },
            MassSpec { mass: Some(1.0e36), ..Default::default() },
            MassSpec { mass: Some(1.0e-37), moments: Some([1.0e30, 1.0, 1.0]), ..Default::default() },
        ] {
            let b = fit(&cells, size, [0; 3], spec).unwrap();
            let w = weigh(&cells, size, [0; 3], Some(&b));
            let heaviest = corners_of(size).map(|p| b.weight_at(p, [0.0; 3])).into_iter().fold(0.0f32, f32::max);
            assert!(heaviest <= HEAVIEST + 1e-3, "{spec:?}: weight {heaviest}");
            assert!(w.mass.is_finite() && w.mass >= MASS.0 * 0.999 && w.mass <= MASS.1.max(weigh(&cells, size, [0; 3], None).mass) * 1.001, "{spec:?}: mass {}", w.mass);
            let inv = invert(&w.inertia);
            assert!(inv.iter().flatten().all(|v| v.is_finite()) && (0..3).all(|a| inv[a][a] > 0.0), "{spec:?}: inverse inertia {inv:?}");
        }
    }

    #[test]
    fn cells_along_one_line_still_move_their_middle_along_it() {
        // CodeRabbit on #1201: four cells on a diagonal made the fit's Jacobian singular, and it stood still at [2, 2].
        let size = [4, 4, 1];
        let mut cells = vec![0; 16];
        for k in 0..4 {
            cells[k + k * 4] = kind(STEEL, OWN);
        }
        let b = fit(&cells, size, [0; 3], MassSpec { com: Some([2.5, 2.5, 0.5]), ..Default::default() }).unwrap();
        let w = weigh(&cells, size, [0; 3], Some(&b));
        assert!((w.com[0] - 2.5).abs() < 0.05 && (w.com[1] - 2.5).abs() < 0.05, "middle {:?}", w.com);
    }
}
