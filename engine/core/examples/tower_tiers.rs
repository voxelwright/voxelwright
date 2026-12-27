//! Native-only stdin/stdout adapter for tower_tiers.mjs. No runtime interface.
#[path = "../src/roofs/tiers.rs"]
mod tiers;
use std::io::{self, Read};
use tiers::{Method, Survey, Tier, predict};

fn parse(line: &str) -> Result<Survey, &'static str> {
    let mut words = line.split_ascii_whitespace();
    let mut next = || {
        words
            .next()
            .and_then(|v| v.parse::<i32>().ok())
            .ok_or("invalid integer")
    };
    let base = next()?;
    let origin = [next()?, next()?];
    let (w, h, n) = (next()?, next()?, next()?);
    if !(1..=512).contains(&w) || !(1..=512).contains(&h) || !(3..=512).contains(&n) {
        return Err("invalid dimensions");
    }
    let mut rings = vec![];
    let mut ring = vec![];
    for _ in 0..n {
        ring.push([next()?, next()?]);
        if next()? & 4 != 0 {
            rings.push(std::mem::take(&mut ring))
        }
    }
    if !ring.is_empty() {
        return Err("unterminated ring");
    }
    let mut heights = Vec::with_capacity((w * h) as usize);
    for _ in 0..w * h {
        heights.push(i16::try_from(next()?).map_err(|_| "height overflow")?)
    }
    let count = next()?;
    if !(0..=64).contains(&count) {
        return Err("too many adjacent outlines");
    }
    let mut neighbours = vec![];
    let mut total = 0;
    for _ in 0..count {
        let n = next()?;
        if !(3..=1024).contains(&n) {
            return Err("bad adjacent outline");
        }
        total += n;
        if total > 4096 {
            return Err("adjacent outlines too complex");
        }
        let mut rings = vec![];
        for j in 0..n {
            let p = [next()?, next()?];
            if p.iter().any(|v| v.unsigned_abs() > 10000000) {
                return Err("bad adjacent coordinate");
            }
            ring.push(p);
            if next()? & 4 != 0 || j + 1 == n {
                rings.push(std::mem::take(&mut ring))
            }
        }
        neighbours.push(rings)
    }
    if words.next().is_some() {
        return Err("trailing data");
    }
    let mut s = Survey {
        base,
        origin,
        width: w as usize,
        rings,
        heights,
    };
    s.validate(&neighbours)?;
    Ok(s)
}

fn plan(tiers: &[Tier]) -> String {
    tiers
        .iter()
        .map(|t| {
            let p = t.parent.map_or("null".into(), |i| i.to_string());
            format!(r#"{{"parent":{p},"top":{},"ring":{:?}}}"#, t.top, t.ring)
        })
        .collect::<Vec<_>>()
        .join(",")
}

// Compare substantial masses, including those below 40 m. Sibling roofs
// can have similar tops. Compare the union at each support cut.
fn overlap(model: &[Tier], s: &Survey, other: Option<&[Tier]>) -> f64 {
    let mut worst = 1.0f64;
    for t in &model[1..] {
        let cut = (model[t.parent.unwrap()].top + t.top) / 2;
        let (mut common, mut union) = (0, 0);
        for i in s.samples() {
            let p = s.centre(i);
            let seen = other.map_or_else(|| i32::from(s.heights[i]), |m| predict(m, p)) >= cut;
            let raised = predict(model, p) >= cut;
            common += usize::from(raised && seen);
            union += usize::from(raised || seen);
        }
        if union > 0 {
            worst = worst.min(common as f64 / union as f64)
        }
    }
    worst
}

// Withhold 1 m² patches on three offsets. Count failed refits too. Compare
// major levels and the plan at the same cuts before and after withholding.
fn check(s: &mut Survey, model: &[Tier], method: Method) -> String {
    let (mut count, mut raw, mut fitted, mut raw_close, mut fit_close, mut stable) = (0, 0, 0, 0, 0, 0);
    for phase in [0, 20, 40] {
        let mut withheld = Vec::new();
        for i in 0..s.heights.len() {
            if s.heights[i] != i16::MIN && s.centre(i).iter().all(|v| (v + phase).rem_euclid(60) < 20) {
                withheld.push((i, s.heights[i]));
                s.heights[i] = i16::MIN;
            }
        }
        if let Ok(other) = s.fit(method) {
            let matched = model.iter().all(|t| {
                other
                    .iter()
                    .any(|u| (t.top - u.top).abs() <= 5 && t.parent.is_some() == u.parent.is_some())
            });
            if matched && overlap(model, s, Some(&other)) >= 0.8 && overlap(&other, s, Some(model)) >= 0.8 {
                stable += 1
            }
            for &(i, y) in &withheld {
                let p = s.centre(i);
                let Some(j) = s.near(i, 2).filter(|&j| s.heights[j] != i16::MIN).min_by_key(|&j| {
                    let [x, z] = s.centre(j);
                    (x - p[0]).pow(2) + (z - p[1]).pow(2)
                }) else {
                    continue;
                };
                count += 1;
                let diff = (i32::from(y) - i32::from(s.heights[j])).abs();
                let delta = (i32::from(y) - predict(&other, p)).abs();
                raw += diff;
                fitted += delta;
                raw_close += i32::from(diff <= 10);
                fit_close += i32::from(delta <= 10);
            }
        }
        for (i, y) in withheld {
            s.heights[i] = y
        }
    }
    format!(r#""check":[{count},{raw},{fitted},{raw_close},{fit_close}],"stable":{stable}"#)
}

fn candidate(s: &mut Survey, method: Method) -> String {
    let model = match s.fit(method) {
        Err(e) => return format!(r#"{{"reason":"{e}"}}"#),
        Ok(m) => m,
    };
    let mut drawn = vec![i16::MIN; s.heights.len()];
    for i in s.samples() {
        drawn[i] = predict(&model, s.centre(i)) as i16
    }
    format!(
        r#"{{"tiers":[{}],"drawn":{drawn:?},"overlap":{},{} }}"#,
        plan(&model),
        overlap(&model, s, None),
        check(s, &model, method)
    )
}

fn run(line: &str) -> Result<String, &'static str> {
    let mut s = parse(line)?;
    let podium = candidate(&mut s, Method::Podium);
    let crown = candidate(&mut s, Method::Crown);
    let band = candidate(&mut s, Method::CrownBand);
    Ok(format!(
        r#"{{"survey":{:?},"podium":{podium},"crown":{crown},"band":{band}}}"#,
        s.heights
    ))
}
fn main() -> io::Result<()> {
    let mut input = String::new();
    io::stdin().take(4 << 20).read_to_string(&mut input)?;
    if input.len() >= 4 << 20 {
        return Err(io::Error::other("oversized survey"));
    }
    let result = run(&input).unwrap_or_else(|e| format!(r#"{{"reason":"{e}"}}"#));
    println!("{result}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_bad_native_rows() {
        for input in [
            "",
            "1 -5 0 -1 4 6",
            "1 0 0 513 1 3",
            "1 0 0 4 4 512",
            "1 0 0 2 2 3 0 0 0 1 0 0 1 1 4 65535 0 0 0",
        ] {
            assert!(parse(input).is_err())
        }
    }
}
