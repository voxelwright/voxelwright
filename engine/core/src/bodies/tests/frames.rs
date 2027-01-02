//! The wooden frame of a pane goes with it when a rocket takes the glass (#3175).
use super::*;
use crate::kinds::{ROCK, rubble};

/// The shop's floor, and where the rocket strikes the pane: 14 cells over it, as on the street this was found on.
const FLOOR: i32 = 513;
const AT: [i32; 3] = [X, FLOOR + 14, Z];
const LOW: [i32; 3] = [X - 48, FLOOR - 20, Z - 48];
const SIZE: [usize; 3] = [96, 90, 96];

fn row(x: [i32; 2], y: [i32; 2], z: [i32; 2], material: u8) -> BoxRun {
    BoxRun { x0: x[0], x1: x[1], y0: y[0], y1: y[1], z0: z[0], z1: z[1], kind: kind(material, OWN) }
}

/// A brick front three cells thick with a pane in it: a wooden base four cells high, posts beside the glass, a head over it.
fn front() -> Vec<BoxRun> {
    vec![
        row([X - 48, X + 48], [FLOOR - 20, FLOOR], [Z - 48, Z + 48], ROCK),
        row([X - 30, X + 30], [FLOOR, FLOOR + 50], [Z - 1, Z + 2], BRICK),
        row([X - 16, X + 16], [FLOOR, FLOOR + 30], [Z - 1, Z + 2], WOOD),
        row([X - 14, X + 14], [FLOOR + 4, FLOOR + 28], [Z - 1, Z + 2], 0),
        row([X - 14, X + 14], [FLOOR + 4, FLOOR + 28], [Z, Z + 1], GLASS),
    ]
}

fn world(boxes: Vec<BoxRun>) -> Bodies {
    let mut b = Bodies::new();
    b.ground.push(Edit::Boxes(boxes), false, None);
    b
}

fn cells(b: &mut Bodies) -> Vec<Kind> {
    b.ground.region(LOW, SIZE).cells
}

fn place(i: usize) -> [i32; 3] {
    [LOW[0] + (i % SIZE[0]) as i32, LOW[1] + (i / SIZE[0] / SIZE[2]) as i32, LOW[2] + (i / SIZE[0] % SIZE[2]) as i32]
}

fn off(c: [i32; 3]) -> i32 {
    (0..3).map(|a| (c[a] - AT[a]).pow(2)).sum()
}

fn standing(k: Kind, of: u8) -> bool {
    material(k) == of && !rubble(k)
}

/// The cells a blast of `radius` takes past what its ball alone empties.
fn taken_past_the_ball(boxes: &[BoxRun], radius: i32) -> Vec<([i32; 3], Kind)> {
    let mut b = world(boxes.to_vec());
    b.blast(AT, radius, None, false);
    let after = cells(&mut b);
    let mut b = world(boxes.to_vec());
    b.ground.push(Edit::Ball { centre: AT, radius, kind: 0 }, false, None);
    cells(&mut b).into_iter().zip(after).enumerate()
        .filter(|&(_, (ball, now))| ball != 0 && (now == 0 || rubble(now)))
        .map(|(i, (ball, _))| (place(i), ball)).collect()
}

/// It held to 12-15 cells of the strike, so the base stood under the broken pane as a step nobody runs over.
#[test]
fn a_rocket_leaves_no_base_under_the_pane_it_broke() {
    let mut b = world(front());
    b.blast(AT, 12, None, false);
    let left = |b: &mut Bodies| cells(b).into_iter().enumerate()
        .filter(|&(i, k)| standing(k, WOOD) && place(i)[1] < FLOOR + 4 && (place(i)[0] - X).abs() <= 8).count();
    assert_eq!(left(&mut b), 0, "wood stands over the shop's floor under the broken pane");
    run(&mut b, 5.0);
    assert_eq!(left(&mut b), 0, "and after what flew has come down");
}

/// Only wood, only beside glass that went, and no further than 17 cells of a rocket: under it, never over it.
#[test]
fn the_frame_is_wood_close_to_the_glass_and_to_the_strike() {
    let mut boxes = front();
    // A counter and a fence three cells off the pane, and boards that no glass is near.
    boxes.push(row([X - 12, X + 12], [FLOOR, FLOOR + 10], [Z + 4, Z + 6], WOOD));
    boxes.push(row([X - 12, X + 12], [FLOOR, FLOOR + 10], [Z - 5, Z - 3], WOOD));
    let more = taken_past_the_ball(&boxes, 12);
    assert!(more.len() > 50, "only {} cells of the frame went", more.len());
    for &(c, k) in &more {
        assert!(standing(k, WOOD), "{c:?} is {k}, no wood");
        assert!(off(c) <= 17 * 17, "{c:?} is {:.1} cells from the strike", (off(c) as f32).sqrt());
        assert!((Z - 2..=Z + 2).contains(&c[2]), "{c:?} is no part of the front");
        assert!(c[1] < FLOOR + 28, "{c:?} is over the pane");
    }
    // The same boards with no glass between them, and a pane in a brick wall.
    let blind: Vec<BoxRun> = boxes.iter().filter(|b| material(b.kind) != GLASS).copied().collect();
    assert_eq!(taken_past_the_ball(&blind, 12), [], "no pane, and still a frame goes");
    let brick: Vec<BoxRun> = front().into_iter().filter(|b| material(b.kind) != WOOD).collect();
    assert_eq!(taken_past_the_ball(&brick, 12), [], "brick beside a pane is no frame");
}

/// A round, a tool or a small charge leaves the frame, as ever. From a rocket up it goes as far as the blast is big.
#[test]
fn the_frame_goes_from_a_rocket_up() {
    for radius in [1, 2, 4, 6, 8, 11] {
        assert_eq!(taken_past_the_ball(&front(), radius), [], "a blast of {radius} took some frame");
    }
    for radius in [12, 16, 24] {
        let more = taken_past_the_ball(&front(), radius);
        let reach = radius * 17 / 12;
        assert!(more.iter().all(|&(c, k)| off(c) <= reach * reach && standing(k, WOOD)), "a blast of {radius} took what is no frame");
    }
    let left = |radius| {
        let mut b = world(front());
        b.blast(AT, radius, None, false);
        cells(&mut b).into_iter().filter(|&k| standing(k, WOOD)).count()
    };
    let left = [11, 12, 16, 24].map(left);
    assert!(left.is_sorted_by(|a, b| a >= b), "a bigger blast leaves more frame: {left:?}");
}

/// Each cell of the frame is thrown, lies or is dust: it does not vanish, and none is there twice.
#[test]
fn what_the_frame_was_is_thrown_with_the_rest() {
    let mut b = world(front());
    let before = cells(&mut b).into_iter().filter(|&k| material(k) == WOOD).count();
    b.blast(AT, 12, None, false);
    let now = cells(&mut b);
    let (stands, lies) = (now.iter().filter(|&&k| standing(k, WOOD)).count(), now.iter().filter(|&&k| material(k) == WOOD && rubble(k)).count());
    let flies: usize = b.list.iter().map(|body| body.cells.iter().filter(|&&k| material(k) == WOOD).count()).sum();
    let dust: usize = streaming::collect_dust(&b.out).into_iter().filter(|&(k, _)| material(k) == WOOD).map(|(_, n)| n as usize).sum();
    assert_eq!(stands + lies + flies + dust, before, "{stands} stand, {lies} lie, {flies} fly, {dust} dust");
}

/// Pieces of 13 to 30 cells lay across the opening and stopped who ran in. The blast's own pieces are as ever: what is not
/// of the frame flies in the same lumps, and none of the frame is joined to them.
#[test]
fn the_frame_flies_in_splinters_of_eight_cells() {
    for radius in [12, 16] {
        let frame: std::collections::BTreeSet<[i32; 3]> = taken_past_the_ball(&front(), radius).into_iter().map(|(c, _)| c).collect();
        let mut b = world(front());
        b.blast(AT, radius, None, false);
        let (mut splinters, mut most) = (0, 0);
        for body in &b.list {
            let [sx, _, sz] = body.size;
            let of_frame = body.cells.iter().enumerate().filter(|&(_, &k)| k != 0)
                .filter(|&(i, _)| frame.contains(&[body.born[0] + (i % sx) as i32, body.born[1] + (i / sx / sz) as i32, body.born[2] + (i / sx % sz) as i32])).count();
            assert!(of_frame == 0 || of_frame == body.count, "a piece of {} cells has {of_frame} of the frame", body.count);
            if of_frame > 0 { (splinters, most) = (splinters + 1, most.max(of_frame)); } else { assert!(body.lump); }
        }
        assert!(splinters > 0 && most == 8, "a blast of {radius}: {splinters} splinters, the biggest of {most} cells");
    }
}

/// The host tells the frame as an edit of its own: a guest has the same wall whether it put the blast in before that
/// edit or after it, and so has whoever plays the edits again. The host's own slow path (a blast made before the host's last
/// edit was heard of) takes the same frame.
#[test]
fn every_page_has_the_same_frame() {
    let blast = Edit::Ball { centre: AT, radius: 12, kind: 0 };
    let mut host = world(front());
    host.blast(AT, 12, None, false);
    let mut told = Vec::new();
    let mut i = 0;
    while i < host.out.len() {
        let (tag, n) = (host.out[i], host.out[i + 1] as usize);
        if tag == EDIT {
            told.push(host.out[i + 8..i + 2 + n].as_chunks::<5>().0.iter()
                .map(|r| Run { x0: r[0] as i32, x1: r[1] as i32, y: r[2] as i32, z: r[3] as i32, kind: r[4] as Kind }).collect::<Vec<_>>());
        }
        i += 2 + n;
    }
    let want = cells(&mut host);
    let differ = |b: &mut Bodies| cells(b).iter().zip(&want).filter(|(a, b)| a != b).count();
    for late in [false, true, false] {
        let mut guest = world(front());
        if !late { guest.ground.push(blast.clone(), false, None); }
        for rows in &told { guest.ground.push(Edit::Runs(rows.clone()), true, None); }
        if late { guest.ground.push(blast.clone(), false, Some(0)); }
        assert_eq!(differ(&mut guest), 0, "the guest's wall is another, the blast heard of late: {late}");
    }
    let mut behind = world(front());
    behind.ground.push(Edit::Runs(vec![Run { x0: X, x1: X + 1, y: FLOOR + 10, z: Z + 6, kind: 0 }]), true, None);
    behind.blast(AT, 12, Some(0), false);
    let wood = |cells: &[Kind]| cells.iter().filter(|&&k| standing(k, WOOD)).count();
    assert_eq!(wood(&cells(&mut behind)), wood(&want), "the slow path leaves another frame");
}
