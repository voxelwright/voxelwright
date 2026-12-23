use std::fs;
use std::process::ExitCode;

use clap::Parser;
use village_master::config::Config;
use village_master::state::State;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let cfg = Config::parse();
    let token = match &cfg.admin_token_file {
        None => None,
        Some(p) => match fs::read_to_string(p) {
            Ok(t) if t.trim().len() >= 16 => Some(t.trim().to_string()),
            Ok(_) => {
                eprintln!("the admin token in {} is under 16 characters", p.display());
                return ExitCode::FAILURE;
            }
            Err(e) => {
                eprintln!("cannot read {}: {e}", p.display());
                return ExitCode::FAILURE;
            }
        },
    };
    let phrase_key = match &cfg.phrase_key_file {
        None => None,
        Some(p) => match fs::read(p) {
            Ok(k) if k.trim_ascii().len() >= 32 => Some(k.trim_ascii().to_vec()),
            Ok(_) => {
                eprintln!("the phrase key in {} is under 32 bytes", p.display());
                return ExitCode::FAILURE;
            }
            Err(e) => {
                eprintln!("cannot read {}: {e}", p.display());
                return ExitCode::FAILURE;
            }
        },
    };
    if phrase_key.is_none() {
        eprintln!("no --phrase-key-file: servers' phrases change when the master restarts");
    }
    let listener = match tokio::net::TcpListener::bind(cfg.listen).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot listen on {}: {e}", cfg.listen);
            return ExitCode::FAILURE;
        }
    };
    eprintln!(
        "village-master {} on http://{}",
        env!("CARGO_PKG_VERSION"),
        cfg.listen
    );
    if cfg.stun.is_empty() {
        eprintln!(
            "no --stun given: GET /ice answers an empty list, so players find each other only on one network"
        );
    }
    match &cfg.behind_proxy {
        Some(h) => eprintln!("trusted proxies name callers with the {h} header"),
        None => eprintln!(
            "callers are named by their socket's peer address (behind a proxy, add --behind-proxy)"
        ),
    }
    if token.is_some() {
        eprintln!("operator routes on: DELETE /lobbies/<id>, POST /bans");
    }
    if cfg.pages_host() {
        eprintln!(
            "pages of {} may host games: {} in all, {} from one address, {} players each, never listed",
            cfg.page_origin.join(", "),
            cfg.max_page_games,
            cfg.max_page_games_per_addr,
            cfg.page_most
        );
    }
    let hosts = match cfg.hosts_listen {
        None => None,
        Some(at) => match tokio::net::TcpListener::bind(at).await {
            Ok(l) => {
                eprintln!("servers say hello on http://{at} and nowhere else");
                Some(l)
            }
            Err(e) => {
                eprintln!("cannot listen on {at}: {e}");
                return ExitCode::FAILURE;
            }
        },
    };
    let st = State::new(cfg, token, phrase_key.as_deref());
    if let Some(l) = hosts {
        tokio::spawn(village_master::serve_hosts(l, st.clone()));
    }
    if let Some(port) = st.cfg.stun_port {
        let ip = st.cfg.stun_ip.unwrap_or(st.cfg.listen.ip());
        match tokio::net::UdpSocket::bind((ip, port)).await {
            Ok(sock) => {
                eprintln!("answering STUN binding requests on udp {ip}:{port}");
                tokio::spawn(village_master::stun::serve(sock, st.clone()));
            }
            Err(e) => {
                eprintln!("cannot listen for STUN on udp {ip}:{port}: {e}");
                return ExitCode::FAILURE;
            }
        }
    }
    tokio::select! {
        _ = village_master::serve(listener, st) => {}
        _ = tokio::signal::ctrl_c() => eprintln!("stopping"),
    }
    ExitCode::SUCCESS
}
