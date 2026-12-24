//! Walls that look on no street (#2580). A front is what an owner pays for: the sides behind it are common brick, plain boards
//! or bare concrete, painted once in a duller tone and patched since. Without this a building showed its front's paint, clean
//! and whole, on ten metres of blank wall over a lower neighbour.

use super::*;

/// The blank wall of a building at a place of it, `up` cells over its base, `top` where the wall ends. Only a building the
/// city lists has a front of its own to differ from.
pub(super) fn cell(b: &Building, p: &Probe, up: i32, top: i32, size: i32) -> Kind {
    // A strip of metal keeps the rain out of the wall's head.
    if up >= top - size.max(1) {
        return kind(STEEL, grey(7));
    }
    let (made, tone) = worn(b);
    let own = style_c_key(b);
    let roll = |i: i32, j: i32, salt: u32| hash(i, j, own ^ salt);
    let along = p.along as i32;
    // What ran down from under the strip: a hand's breadth nearly everywhere, and in one place of three a streak.
    let run = (roll(along >> 1, 0, 0x71) & 63) as i32;
    if top - up < if run < 44 { 3 + run % 3 } else { run - 38 } * size.max(1) {
        return kind(made, tone[1]);
    }
    // Repairs: about one place in ten, each of a size of its own.
    let (i, j) = (along.div_euclid(28), up.div_euclid(19));
    let n = roll(i, j, 0x72);
    let [u, v] = [along.rem_euclid(28), up.rem_euclid(19)];
    let [w, h] = [8 + (n >> 8 & 15) as i32, 5 + (n >> 12 & 7) as i32];
    let [x, y] = [(n >> 16 & 3) as i32, (n >> 18 & 3) as i32];
    if n % 10 == 0 && (x..x + w).contains(&u) && (y..y + h).contains(&v) {
        return kind(made, tone[2]);
    }
    kind(made, tone[0])
}

/// What it is made of, and its three tones: the wall, where water ran, and where it was mended.
fn worn(b: &Building) -> (u8, [u8; 3]) {
    let paint = (b.wall >> 8) as u8;
    // (Tones 7 to 9 of a hue are its dusty ones, kinds.rs.)
    let dusty = |tone: u8| if paint < 16 { grey((paint.max(1) - 1 + tone - 6).min(9)) } else { colour((paint - 16) / 10, tone) };
    let pale = paint < 7 || paint >= 16 && matches!((paint - 16) % 10, 0 | 1 | 7);
    let painted = if pale { [dusty(7), dusty(8), grey(3)] } else { [dusty(8), dusty(9), dusty(7)] };
    let common = [colour(1, 8), colour(1, 9), colour(2, 8)];
    let lot = style_c_key(b).rotate_left(11) % 3;
    if b.arch.form.is_masonry() {
        // Brick behind a brick or a stone front, or the concrete it stands on, painted.
        if material(b.wall) == BRICK || lot == 0 { (BRICK, common) } else { (CONCRETE, painted) }
    } else {
        (WOOD, painted)
    }
}

/// Whether the wall there is one of these.
#[inline]
pub(super) fn is(b: &Building, p: &Probe, size: i32) -> bool {
    b.arch.listed && b.special == 0 && p.looks & 1 == 0 && size <= 8 && p.far < 3.0 * size as f32 && matches!(material(b.wall), BRICK | PLASTER | WOOD | CONCRETE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn building(form: forms::Form, wall: Kind, x: i32) -> Building {
        Building {
            first: 0, count: 0, wall, trim: 9, glass: None, storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false,
            arch: Arch { form, listed: true, ..Default::default() }, eave_med: 100, low: [x, 0], high: [x + 200, 200],
        }
    }

    /// The side of a building is not its front's paint carried round the corner: it is duller, stained and mended, and it
    /// is still one wall.
    #[test]
    fn a_blank_wall_is_plainer_than_the_front_and_has_worn() {
        use forms::Form::*;
        for (form, wall) in [(ApartmentHouse, kind(CONCRETE, colour(2, 3))), (ApartmentHouse, kind(BRICK, colour(1, 5))), (EdwardianFlats, kind(PLASTER, colour(1, 4))), (QueenAnne, kind(PLASTER, grey(0)))] {
            for x in 0..12 {
                let b = building(form, wall, x * 311);
                let mut p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 0.0, round: 0.0, long: 180.0, looks: 1, side: 0, on: [0.0; 2] };
                assert!(!is(&b, &p, 1), "a wall with windows over a yard is none of these");
                p.looks = 128;
                assert!(is(&b, &p, 1));
                let mut count = std::collections::HashMap::<Kind, usize>::new();
                for u in 0..180 {
                    for up in 0..160 {
                        p.along = u as f32 + 0.5;
                        *count.entry(cell(&b, &p, up, 160, 1)).or_default() += 1;
                    }
                }
                assert_eq!(count.remove(&kind(STEEL, grey(7))), Some(180), "a strip along its head");
                assert!(!count.contains_key(&wall) || material(wall) == WOOD, "the front's paint");
                let all: usize = count.values().sum();
                let most = *count.values().max().unwrap_or(&0);
                assert!(count.len() == 3 && (78..97).contains(&(most * 100 / all)), "{form:?} {x}: {count:?}");
            }
        }
    }
}
