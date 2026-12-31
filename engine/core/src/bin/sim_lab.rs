//! Native CPU `sim-lab` scenario runner for fast SF Bay demolition inner loops (#2883).
//!
//! Drives real SF Bay demolition scenarios (`clay`, `tower`, `shops`, or `--bay <file>`) through the
//! real Rust `Bodies` + `Ground` + `Fire` + `Support` + `Far` simulation at multi-× realtime
//! (typically 4–9× on full 50-rocket SF barrages) without Wasm-opt, SF bundle builds, Chrome, or WebGPU.

use std::env;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use village_core::bodies::Tier;
use village_core::bodies::sim_scenarios::{
    CauseReport, MAX_ROCKETS, ScenarioConfig, ScenarioKind, ScenarioReport, ScenarioThresholds, run_scenario,
};

const USAGE: &str = "\
sim-lab — native CPU SF Bay demolition scenario runner (#2883)

Usage:
  sim-lab [options]

Options:
  --scenario <clay|tower|shops|all>  Scenario to run (default: clay)
  --rockets <N>                      Number of rockets to fire at 4/s (default: 50)
  --recovery <sec>                   Simulated recovery tail seconds (default: 30)
  --hz <60|25>                       Step cadence in Hz (default: 60)
  --tier <desktop|phone>             Memory/body budget tier (default: desktop)
  --bay <path>                       Optional cooked (BAYC) or raw (BAY1) Bay pack file
  --max-recovery-ms <N>              Max simulated recovery time in ms (default: 2000)
  --min-realtime <f>                 Min simulated-to-wall realtime ratio (default: 1.0)
  --max-step-ms <f>                  Optional max single-step wall time in ms
  --causes                           Say which event, cause and material opened the queues
  --json                             Emit machine-readable JSON to stdout
  -h, --help                         Show this help and exit

Exit codes:
  0  PASS (all invariants met)
  1  FAIL (one or more invariants failed)
  2  Usage or input error";

#[derive(Clone, Debug)]
struct CliArgs {
    scenario_label: String,
    scenarios: Vec<ScenarioKind>,
    rockets: usize,
    recovery_s: f64,
    hz: u32,
    tier: Tier,
    bay_path: Option<PathBuf>,
    thresholds: ScenarioThresholds,
    json: bool,
    causes: bool,
}

enum ParseOutcome {
    Help,
    Run(CliArgs),
    Error(String),
}

fn next_val<'a>(flag: &str, inline: Option<&'a str>, iter: &mut std::slice::Iter<'a, String>) -> Result<&'a str, String> {
    if let Some(v) = inline {
        if v.is_empty() {
            return Err(format!("missing value for {flag}"));
        }
        return Ok(v);
    }
    iter.next()
        .map(String::as_str)
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn parse_non_neg_f64(flag: &str, raw: &str) -> Result<f64, String> {
    let v: f64 = raw.parse().map_err(|_| format!("invalid number for {flag}: {raw}"))?;
    if !v.is_finite() || v < 0.0 {
        return Err(format!("{flag} must be a finite number >= 0, got {raw}"));
    }
    Ok(v)
}

fn parse_pos_f64(flag: &str, raw: &str) -> Result<f64, String> {
    let v: f64 = raw.parse().map_err(|_| format!("invalid number for {flag}: {raw}"))?;
    if !v.is_finite() || v <= 0.0 {
        return Err(format!("{flag} must be a finite number > 0, got {raw}"));
    }
    Ok(v)
}

fn parse_args(args: &[String]) -> ParseOutcome {
    let mut scenario_label = "clay".to_owned();
    let mut scenarios = vec![ScenarioKind::Clay];
    let mut rockets = 50usize;
    let mut recovery_s = 30.0f64;
    let mut hz = 60u32;
    let mut tier = Tier::Desktop;
    let mut bay_path: Option<PathBuf> = None;
    let mut thresholds = ScenarioThresholds::default();
    let mut json = false;
    let mut causes = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k, Some(v)),
            _ => (arg.as_str(), None),
        };
        match flag {
            "-h" | "--help" => return ParseOutcome::Help,
            "--json" => {
                if inline.is_some() {
                    return ParseOutcome::Error("--json does not take a value".to_owned());
                }
                json = true;
            }
            "--causes" => {
                if inline.is_some() {
                    return ParseOutcome::Error("--causes does not take a value".to_owned());
                }
                causes = true;
            }
            "--scenario" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                if val == "all" {
                    scenario_label = "all".to_owned();
                    scenarios = ScenarioKind::ALL.to_vec();
                } else if let Some(kind) = ScenarioKind::parse(val) {
                    scenario_label = kind.as_str().to_owned();
                    scenarios = vec![kind];
                } else {
                    return ParseOutcome::Error(format!(
                        "invalid --scenario {val:?} (expected clay, tower, shops, or all)"
                    ));
                }
            }
            "--rockets" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                rockets = match val.parse::<usize>() {
                    Ok(n) if n <= MAX_ROCKETS => n,
                    Ok(n) => {
                        return ParseOutcome::Error(format!(
                            "--rockets {n} exceeds maximum {MAX_ROCKETS}"
                        ));
                    }
                    Err(_) => return ParseOutcome::Error(format!("invalid integer for --rockets: {val}")),
                };
            }
            "--recovery" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                recovery_s = match parse_non_neg_f64("--recovery", val) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
            }
            "--hz" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                match val.parse::<u32>() {
                    Ok(60) => hz = 60,
                    Ok(25) => hz = 25,
                    _ => return ParseOutcome::Error(format!("invalid --hz {val:?} (expected 60 or 25)")),
                }
            }
            "--tier" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                tier = match val {
                    "desktop" => Tier::Desktop,
                    "phone" => Tier::Phone,
                    _ => return ParseOutcome::Error(format!("invalid --tier {val:?} (expected desktop or phone)")),
                };
            }
            "--bay" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                bay_path = Some(PathBuf::from(val));
            }
            "--max-recovery-ms" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                thresholds.max_recovery_ms = match parse_non_neg_f64("--max-recovery-ms", val) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
            }
            "--min-realtime" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                thresholds.min_realtime = match parse_pos_f64("--min-realtime", val) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
            }
            "--max-step-ms" => {
                let val = match next_val(flag, inline, &mut iter) {
                    Ok(v) => v,
                    Err(e) => return ParseOutcome::Error(e),
                };
                thresholds.max_step_ms = match parse_pos_f64("--max-step-ms", val) {
                    Ok(v) => Some(v),
                    Err(e) => return ParseOutcome::Error(e),
                };
            }
            other => return ParseOutcome::Error(format!("unknown argument: {other}")),
        }
    }

    ParseOutcome::Run(CliArgs {
        scenario_label,
        scenarios,
        rockets,
        recovery_s,
        hz,
        tier,
        bay_path,
        thresholds,
        json,
        causes,
    })
}

fn tier_str(tier: Tier) -> &'static str {
    match tier {
        Tier::Desktop => "desktop",
        Tier::Tablet => "tablet",
        Tier::Phone => "phone",
    }
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_json_f64(out: &mut String, v: f64) {
    if v.is_finite() {
        let _ = write!(out, "{v:.3}");
    } else {
        out.push_str("null");
    }
}

fn push_json_opt_f64(out: &mut String, v: Option<f64>) {
    match v {
        Some(x) => push_json_f64(out, x),
        None => out.push_str("null"),
    }
}

fn push_json_opt_str(out: &mut String, v: Option<&str>) {
    match v {
        Some(s) => push_json_str(out, s),
        None => out.push_str("null"),
    }
}

fn push_json_causes(out: &mut String, causes: &CauseReport) {
    let _ = write!(out, "{{\"enabled\":true,\"total\":{},\"dropped\":{},\"groups\":[", causes.total, causes.dropped);
    for (i, g) in causes.groups.iter().enumerate() {
        out.push_str(if i > 0 { ",{\"event\":" } else { "{\"event\":" });
        push_json_str(out, g.event);
        out.push_str(",\"cause\":");
        push_json_str(out, g.cause);
        out.push_str(",\"material\":");
        push_json_str(out, g.material);
        let _ = write!(
            out,
            ",\"count\":{},\"total_cells\":{},\"max_cells\":{},\"first_tick\":{},\"last_tick\":{},\"sample_body_id\":{}}}",
            g.count, g.total_cells, g.max_cells, g.first_tick, g.last_tick, g.sample_body_id
        );
    }
    out.push_str("]}");
}

fn format_report_json(cli: &CliArgs, reports: &[ScenarioReport], total_wall_ms: f64) -> String {
    let all_pass = reports.iter().all(|r| r.pass);
    let mut out = String::with_capacity(1024 * reports.len().max(1));
    out.push_str("{\"version\":1,\"pass\":");
    out.push_str(if all_pass { "true" } else { "false" });
    out.push_str(",\"verdict\":");
    push_json_str(&mut out, if all_pass { "PASS" } else { "FAIL" });
    out.push_str(",\"config\":{\"scenario\":");
    push_json_str(&mut out, &cli.scenario_label);
    let _ = write!(out, ",\"rockets\":{},\"recovery_s\":", cli.rockets);
    push_json_f64(&mut out, cli.recovery_s);
    let _ = write!(out, ",\"hz\":{},\"tier\":", cli.hz);
    push_json_str(&mut out, tier_str(cli.tier));
    out.push_str(",\"bay\":");
    push_json_opt_str(&mut out, cli.bay_path.as_deref().and_then(|p| p.to_str()));
    out.push_str(",\"thresholds\":{\"max_recovery_ms\":");
    push_json_f64(&mut out, cli.thresholds.max_recovery_ms);
    out.push_str(",\"min_realtime\":");
    push_json_f64(&mut out, cli.thresholds.min_realtime);
    out.push_str(",\"max_step_ms\":");
    push_json_opt_f64(&mut out, cli.thresholds.max_step_ms);
    out.push_str("}},\"wall_ms\":");
    push_json_f64(&mut out, total_wall_ms);
    out.push_str(",\"scenarios\":[");

    for (idx, r) in reports.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("{\"scenario\":");
        push_json_str(&mut out, r.scenario.as_str());
        out.push_str(",\"tier\":");
        push_json_str(&mut out, tier_str(r.tier));
        let _ = write!(out, ",\"hz\":{},\"rockets\":{},\"recovery_s\":", r.hz, r.rockets);
        push_json_f64(&mut out, r.recovery_s);
        out.push_str(",\"bay\":");
        push_json_opt_str(&mut out, r.bay.as_deref());
        out.push_str(",\"wall_ms\":");
        push_json_f64(&mut out, r.wall_ms);
        out.push_str(",\"sim_s\":");
        push_json_f64(&mut out, r.sim_s);
        out.push_str(",\"sim_realtime_ratio\":");
        push_json_f64(&mut out, r.sim_realtime_ratio);

        out.push_str(",\"blast_ms\":{\"p50\":");
        push_json_f64(&mut out, r.blast_ms.p50);
        out.push_str(",\"p95\":");
        push_json_f64(&mut out, r.blast_ms.p95);
        out.push_str(",\"max\":");
        push_json_f64(&mut out, r.blast_ms.max);
        out.push_str(",\"total\":");
        push_json_f64(&mut out, r.blast_ms.total);

        out.push_str("},\"step_ms\":{\"p50\":");
        push_json_f64(&mut out, r.step_ms.p50);
        out.push_str(",\"p95\":");
        push_json_f64(&mut out, r.step_ms.p95);
        out.push_str(",\"max\":");
        push_json_f64(&mut out, r.step_ms.max);
        out.push_str(",\"total\":");
        push_json_f64(&mut out, r.step_ms.total);
        let _ = write!(out, ",\"steps\":{}}},\"worst_step_ms\":", r.step_ms.steps);
        push_json_f64(&mut out, r.step_ms.max);

        out.push_str(",\"recovery_ms\":");
        push_json_opt_f64(&mut out, r.recovery_ms);
        out.push_str(",\"first_drain_ms\":");
        push_json_opt_f64(&mut out, r.first_drain_ms);
        let _ = write!(
            out,
            ",\"reopenings\":{},\"forced_flushes\":{},\"max_support_depth\":{},\"max_solve_cells\":{},\"asleep_unsupported\":{},\"asleep_unsupported_peak\":{},\"final_bodies\":{},\"peak_bodies\":{},\"burning_peak\":{},\"burning_end\":{},\"pass\":{},\"failures\":[",
            r.reopenings,
            r.forced_flushes,
            r.max_support_depth,
            r.max_solve_cells,
            r.asleep_unsupported,
            r.asleep_unsupported_peak,
            r.final_bodies,
            r.peak_bodies,
            r.burning_peak,
            r.burning_end,
            if r.pass { "true" } else { "false" }
        );
        for (fi, msg) in r.failures.iter().enumerate() {
            if fi > 0 {
                out.push(',');
            }
            push_json_str(&mut out, msg);
        }
        out.push(']');
        if let Some(causes) = &r.causes {
            out.push_str(",\"causes\":");
            push_json_causes(&mut out, causes);
        }
        out.push('}');
    }

    out.push_str("]}");
    out
}

fn format_report_human(reports: &[ScenarioReport], total_wall_ms: f64) -> String {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "{:<8} {:<6} {:>9} {:>7} {:>8} {:>9} {:>9} {:>8} {:>6} {:>7} {:>7} {:>10} {:>10}",
        "SCENARIO", "STATE", "WALL(ms)", "SIM(s)", "RT(x)", "STEP_MAX", "RECOV(ms)", "REOPEN", "FLUSH", "UNSUP", "SOLVE", "BODIES", "FIRE"
    );
    for r in reports {
        let recov = match r.recovery_ms {
            Some(ms) => format!("{ms:.1}"),
            None => "OPEN".to_owned(),
        };
        let bodies = format!("{}/{}", r.final_bodies, r.peak_bodies);
        let fire = format!("{}/{}", r.burning_end, r.burning_peak);
        let unsup = format!("{}/{}", r.asleep_unsupported, r.asleep_unsupported_peak);
        let _ = writeln!(
            out,
            "{:<8} {:<6} {:>9.1} {:>7.2} {:>7.1}x {:>8.2}ms {:>9} {:>6} {:>7} {:>7} {:>7} {:>10} {:>10}",
            r.scenario.as_str(),
            if r.pass { "PASS" } else { "FAIL" },
            r.wall_ms,
            r.sim_s,
            r.sim_realtime_ratio,
            r.step_ms.max,
            recov,
            r.reopenings,
            r.forced_flushes,
            unsup,
            r.max_solve_cells,
            bodies,
            fire
        );
        for f in &r.failures {
            let _ = writeln!(out, "  FAIL [{}]: {f}", r.scenario.as_str());
        }
        if let Some(causes) = &r.causes {
            let _ = writeln!(out, "  causes [{}]: {} told, {} dropped", r.scenario.as_str(), causes.total, causes.dropped);
            for g in &causes.groups {
                let _ = writeln!(out, "    {:>6} x {} by {} ({}), {} cells", g.count, g.event, g.cause, g.material, g.total_cells);
            }
        }
    }
    let all_pass = reports.iter().all(|r| r.pass);
    let _ = write!(
        out,
        "verdict: {} ({} scenario{}, total wall {:.1} ms)",
        if all_pass { "PASS" } else { "FAIL" },
        reports.len(),
        if reports.len() == 1 { "" } else { "s" },
        total_wall_ms
    );
    out
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let cli = match parse_args(&raw_args) {
        ParseOutcome::Help => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        ParseOutcome::Error(msg) => {
            eprintln!("sim-lab: {msg}\n\n{USAGE}");
            return ExitCode::from(2);
        }
        ParseOutcome::Run(cfg) => cfg,
    };

    let t0 = Instant::now();
    let mut reports = Vec::with_capacity(cli.scenarios.len());
    for &kind in &cli.scenarios {
        let mut cfg = ScenarioConfig::new(kind);
        cfg.rockets = cli.rockets;
        cfg.recovery_s = cli.recovery_s;
        cfg.hz = cli.hz;
        cfg.tier = cli.tier;
        cfg.bay_path = cli.bay_path.clone();
        cfg.thresholds = cli.thresholds;
        cfg.causes = cli.causes;

        match run_scenario(&cfg) {
            Ok(report) => reports.push(report),
            Err(err) => {
                if cli.json {
                    let mut out = String::from("{\"version\":1,\"pass\":false,\"verdict\":\"ERROR\",\"error\":");
                    push_json_str(&mut out, &err);
                    out.push('}');
                    println!("{out}");
                } else {
                    eprintln!("sim-lab: {err}");
                }
                return ExitCode::from(2);
            }
        }
    }
    let total_wall_ms = t0.elapsed().as_secs_f64() * 1e3;
    let all_pass = reports.iter().all(|r| r.pass);

    if cli.json {
        println!("{}", format_report_json(&cli, &reports, total_wall_ms));
    } else {
        println!("{}", format_report_human(&reports, total_wall_ms));
    }

    if all_pass {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vec_s(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parse_defaults_and_flags() {
        let ParseOutcome::Run(def) = parse_args(&[]) else {
            panic!("empty args must succeed");
        };
        assert_eq!(def.scenario_label, "clay");
        assert_eq!(def.scenarios, vec![ScenarioKind::Clay]);
        assert_eq!(def.rockets, 50);
        assert_eq!(def.recovery_s, 30.0);
        assert_eq!(def.hz, 60);
        assert_eq!(def.tier, Tier::Desktop);
        assert!(!def.json);
        assert!(!def.causes);

        let ParseOutcome::Run(all) = parse_args(&vec_s(&[
            "--scenario", "all",
            "--rockets=12",
            "--recovery", "5.5",
            "--hz", "25",
            "--tier", "phone",
            "--bay", "/tmp/tile.bayc",
            "--max-recovery-ms", "1500",
            "--min-realtime", "2.5",
            "--max-step-ms", "16.5",
            "--json",
            "--causes",
        ])) else {
            panic!("valid flags must parse");
        };
        assert_eq!(all.scenarios.len(), 3);
        assert_eq!(all.rockets, 12);
        assert_eq!(all.recovery_s, 5.5);
        assert_eq!(all.hz, 25);
        assert_eq!(all.tier, Tier::Phone);
        assert_eq!(all.bay_path, Some(PathBuf::from("/tmp/tile.bayc")));
        assert_eq!(all.thresholds.max_recovery_ms, 1500.0);
        assert_eq!(all.thresholds.min_realtime, 2.5);
        assert_eq!(all.thresholds.max_step_ms, Some(16.5));
        assert!(all.json);
        assert!(all.causes);
    }

    #[test]
    fn parse_help_and_errors() {
        assert!(matches!(parse_args(&vec_s(&["--help"])), ParseOutcome::Help));
        assert!(matches!(parse_args(&vec_s(&["-h"])), ParseOutcome::Help));
        assert!(matches!(parse_args(&vec_s(&["--scenario", "bogus"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--hz", "30"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--tier", "xbox"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--causes=yes"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--unknown"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--rockets"])), ParseOutcome::Error(_)));
        assert!(matches!(parse_args(&vec_s(&["--rockets", "999999"])), ParseOutcome::Error(_)));
    }

    #[test]
    fn json_string_escaping_handles_quotes_backslashes_and_controls() {
        let mut s = String::new();
        push_json_str(&mut s, "a\"b\\c\nd\te\x01");
        assert_eq!(s, "\"a\\\"b\\\\c\\nd\\te\\u0001\"");
    }
    #[test]
    fn causes_are_in_the_report_only_when_asked_for() {
        let run = |flags: &[&str]| {
            let ParseOutcome::Run(cli) = parse_args(&vec_s(flags)) else { panic!("valid flags must parse") };
            let mut cfg = ScenarioConfig::new(ScenarioKind::Clay);
            (cfg.rockets, cfg.recovery_s, cfg.hz, cfg.causes) = (cli.rockets, cli.recovery_s, cli.hz, cli.causes);
            let reports = [run_scenario(&cfg).expect("scenario must run")];
            (format_report_json(&cli, &reports, 1.0), format_report_human(&reports, 1.0))
        };
        let (json, human) = run(&["--rockets", "2", "--recovery", "0.2", "--hz", "25"]);
        assert!(!json.contains("causes") && !human.contains("causes"), "{json}\n{human}");
        assert!(json.ends_with("]}]}"), "{json}");
        let (json, human) = run(&["--rockets", "2", "--recovery", "0.2", "--hz", "25", "--causes"]);
        assert!(json.contains("\"causes\":{\"enabled\":true,\"total\":"), "{json}");
        assert!(json.contains("{\"event\":\"SUPPORT_REOPENED\",\"cause\":\"BLAST\",\"material\":\"none\",\"count\":"), "{json}");
        assert!(human.contains("causes [clay]:"), "{human}");
    }
}
