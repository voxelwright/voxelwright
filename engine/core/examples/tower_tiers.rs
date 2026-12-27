//! Native-only stdin/stdout adapter for tower_tiers.mjs. No runtime interface.
#[path = "../src/roofs/tiers.rs"]
mod tiers;
use std::io::{self, Read};
use tiers::{Survey, Tier, predict};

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
    s.validate()?;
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

impl Survey {
    // Withhold one square metre in every nine. This tests interpolation
    // against nearest returns, separately from the drawn raw-roof check.
    pub fn check(&mut self) -> String {
        let mut withheld = Vec::new();
        for i in 0..self.heights.len() {
            if self.heights[i] != i16::MIN && self.centre(i).iter().all(|v| v.rem_euclid(60) < 20) {
                withheld.push((i, self.heights[i]));
                self.heights[i] = i16::MIN;
            }
        }
        let Ok(model) = self.fit() else {
            return String::from(r#","check":null"#);
        };
        let mut count = 0;
        let mut raw = 0;
        let mut fitted = 0;
        let mut raw_close = 0;
        let mut fit_close = 0;
        for (i, y) in withheld {
            let p = self.centre(i);
            let Some(j) = self
                .near(i, 2)
                .filter(|&j| self.heights[j] != i16::MIN)
                .min_by_key(|&j| {
                    let [x, z] = self.centre(j);
                    (x - p[0]).pow(2) + (z - p[1]).pow(2)
                })
            else {
                continue;
            };
            count += 1;
            let diff = (i32::from(y) - i32::from(self.heights[j])).abs();
            let delta = (i32::from(y) - predict(&model, p)).abs();
            raw += diff;
            fitted += delta;
            raw_close += i32::from(diff <= 10);
            fit_close += i32::from(delta <= 10);
        }
        format!(r#","check":[{count},{raw},{fitted},{raw_close},{fit_close}]"#)
    }
}

fn run(line: &str) -> Result<String, &'static str> {
    let mut s = parse(line)?;
    let mut evidence = format!(r#""survey":{:?}"#, s.heights);
    match s.fit() {
        Err(e) => evidence.push_str(&format!(r#","reason":"{e}""#)),
        Ok(model) => {
            let mut drawn = vec![i16::MIN; s.heights.len()];
            for i in s.samples() {
                drawn[i] = predict(&model, s.centre(i)) as i16
            }
            evidence.push_str(&format!(r#","tiers":[{}],"drawn":{drawn:?}"#, plan(&model)));
            evidence.push_str(&s.check());
        }
    }
    Ok(format!("{{{evidence}}}"))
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
