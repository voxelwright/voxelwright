//! Native stdin/stdout adapter for `roofs/crowns.rs` (#2580). No runtime interface.
//!
//! One building a line, all integers after the id: `id base x z width height n`, `n` outline corners as `x z flags`,
//! the samples row by row, then the count of adjacent outlines and each as `n` and its corners. Prints one JSON line
//! each: the samples used, the planes and chains, the drawn heights, and a check that hides 1 m squares and fits again.
#[path = "../src/roofs/crowns.rs"]
mod crowns;
use crowns::{Crown, Survey};
use std::io::{self, BufRead, Write};

type Rings = Vec<Vec<[i32; 2]>>;

fn outline(next: &mut impl FnMut() -> Result<i32, &'static str>, most: i32) -> Result<Rings, &'static str> {
    let n = next()?;
    if !(3..=most).contains(&n) {
        return Err("bad outline");
    }
    let (mut rings, mut ring) = (vec![], vec![]);
    for i in 1..=n {
        ring.push([next()?, next()?]);
        if next()? & 4 != 0 || i == n {
            rings.push(std::mem::take(&mut ring));
        }
    }
    Ok(rings)
}

fn parse(line: &str) -> Result<(Survey, Vec<Rings>), &'static str> {
    let mut words = line.split_ascii_whitespace().skip(1);
    let mut next = || words.next().and_then(|v| v.parse::<i32>().ok()).ok_or("invalid integer");
    let base = next()?;
    let origin = [next()?, next()?];
    let (width, high) = (next()?, next()?);
    if !(1..=512).contains(&width) || !(1..=512).contains(&high) {
        return Err("invalid dimensions");
    }
    let rings = outline(&mut next, 512)?;
    let heights = (0..width * high)
        .map(|_| next().and_then(|v| i16::try_from(v).map_err(|_| "height overflow")))
        .collect::<Result<_, _>>()?;
    let count = next()?;
    if !(0..=64).contains(&count) {
        return Err("too many adjacent outlines");
    }
    let neighbours = (0..count).map(|_| outline(&mut next, 1024)).collect::<Result<_, _>>()?;
    if words.next().is_some() {
        return Err("trailing data");
    }
    Ok((Survey { base, rings, origin, width: width as usize, heights, own: vec![] }, neighbours))
}

/// The drawn height of every cell of the building, measured or not.
fn draw(survey: &Survey, crown: &Crown) -> Vec<Option<i32>> {
    (0..survey.own.len()).map(|i| survey.own[i].then(|| crown.height(survey.centre(i))).flatten()).collect()
}

/// A parapet: a sample one to two metres over its surface within 1.5 m of a lower one or the outer wall. It is left to
/// the roof's own detail and counted apart from both hits and misses.
fn rim(survey: &Survey, drawn: &[Option<i32>], i: usize, height: i16) -> bool {
    let Some(top) = drawn[i] else { return false };
    (11..=20).contains(&(i32::from(height) - top)) && survey.near(i, 3).any(|j| drawn[j].is_none_or(|y| y < top - 10))
}

/// Hides 1 m squares at three offsets, fits the rest and compares the hidden samples with the new fit and with their
/// nearest visible neighbour. A fit is stable when nine cells in ten, and four in five of every face with a twentieth
/// of the roof, stay within a metre.
fn withheld(survey: &mut Survey, crown: &Crown, drawn: &[Option<i32>]) -> ([i32; 6], usize) {
    let (mut sums, mut stable) = ([0; 6], 0);
    let (faces, count) = (survey.surfaces(crown), survey.samples().count());
    for phase in [0, 2, 4] {
        let hidden = survey.hide(phase, phase);
        if let Ok(other) = survey.crown() {
            let other = draw(survey, &other);
            let agree = |cells: &[usize]| {
                cells.iter().filter(|&&i| drawn[i].zip(other[i]).is_some_and(|(a, b)| (a - b).abs() <= 10)).count()
            };
            let all: usize = faces.iter().map(|f| agree(&f.1)).sum();
            let kept = faces.iter().filter(|f| f.1.len() * 20 >= count).all(|f| agree(&f.1) * 5 >= f.1.len() * 4);
            stable += usize::from(kept && all * 10 >= count * 9);
            for &(i, y) in &hidden {
                let p = survey.centre(i);
                let far = |&j: &usize| {
                    let q = survey.centre(j);
                    (q[0] - p[0]).pow(2) + (q[1] - p[1]).pow(2)
                };
                let seen = survey.near(i, 2).filter(|&j| survey.heights[j] != i16::MIN).min_by_key(far);
                let Some((j, top)) = seen.zip(other[i]) else { continue };
                let raw = (i32::from(y) - i32::from(survey.heights[j])).abs();
                let fit = (i32::from(y) - top).abs();
                let edge = fit > 10 && rim(survey, &other, i, y);
                let add = [1, raw, fit, i32::from(raw <= 10), i32::from(fit <= 10), i32::from(edge)];
                sums = std::array::from_fn(|k| sums[k] + add[k]);
            }
        }
        survey.show(hidden);
    }
    (sums, stable)
}

fn run(line: &str) -> Result<String, String> {
    let (mut survey, neighbours) = parse(line)?;
    survey.prepare(&neighbours)?;
    let seen = format!(r#""survey":{:?}"#, survey.heights);
    let crown = match survey.crown() {
        Err(e) => return Ok(format!(r#"{{{seen},"reason":"{e}"}}"#)),
        Ok(c) => c,
    };
    let bytes = crown.encode();
    if Crown::decode(&bytes).as_ref() != Some(&crown) {
        return Err("record does not read back".into());
    }
    let drawn = draw(&survey, &crown);
    let faces = survey.surfaces(&crown);
    // Samples on faces of 9 square metres or more where under 65% of the face lies within a metre of its survey.
    let hit = |&&i: &&usize| drawn[i].is_some_and(|y| (y - i32::from(survey.heights[i])).abs() <= 10);
    let poor = |f: &&(u16, Vec<usize>)| f.1.len() >= 36 && f.1.iter().filter(hit).count() * 20 < f.1.len() * 13;
    let loose: usize = faces.iter().filter(poor).map(|f| f.1.len()).sum();
    // An unmeasured cell must not leave the range of what was measured around it.
    let wild = (0..drawn.len())
        .filter(|&i| {
            let near = || survey.near(i, 6).map(|j| survey.heights[j]).filter(|&h| h != i16::MIN).map(i32::from);
            drawn[i].is_some_and(|y| near().max().is_none_or(|h| y > h + 10) || near().min().is_none_or(|h| y < h - 10))
        })
        .count();
    let rims: Vec<usize> = survey.samples().filter(|&i| rim(&survey, &drawn, i, survey.heights[i])).collect();
    let (check, stable) = withheld(&mut survey, &crown, &drawn);
    let planes: Vec<String> = crown.planes.iter().map(|p| format!("[{},{},{}]", p.top, p.slope[0], p.slope[1])).collect();
    let chains: Vec<String> =
        crown.chains.iter().map(|c| format!(r#"{{"sides":{:?},"points":{:?}}}"#, c.sides, c.points)).collect();
    let side: Vec<String> = crown.side.iter().map(|s| format!("[{},{}]", s.0, s.1)).collect();
    let shown = |i: usize| drawn[i].filter(|_| survey.heights[i] != i16::MIN).unwrap_or(i16::MIN.into());
    let heights: Vec<i32> = (0..drawn.len()).map(shown).collect();
    Ok(format!(
        concat!(
            r#"{{{},"origin":{:?},"size":{:?},"planes":[{}],"side":[{}],"chains":[{}],"faces":{},"bytes":{},"#,
            r#""drawn":{:?},"loose":{},"wild":{},"rims":{:?},"check":{:?},"stable":{}}}"#
        ),
        seen,
        crown.origin,
        crown.size,
        planes.join(","),
        side.join(","),
        chains.join(","),
        faces.len(),
        bytes.len(),
        heights,
        loose,
        wild,
        rims,
        check,
        stable,
    ))
}

fn main() -> io::Result<()> {
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        match run(&line?) {
            Ok(s) => writeln!(out, "{s}")?,
            Err(e) => writeln!(out, r#"{{"reason":"{e}"}}"#)?,
        }
    }
    Ok(())
}
