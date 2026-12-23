//! Flags. Every limit has one here, with the default the master runs with.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use clap::Parser;

use crate::state::Host;

#[derive(Parser, Debug, Clone)]
#[command(
    name = "village-master",
    version,
    about = "Lists Village lobbies and passes one WebRTC offer and one answer for each join. It never carries game traffic and keeps nothing on disk."
)]
pub struct Config {
    /// Address to listen on (plain HTTP; put a proxy that ends TLS in front).
    #[arg(long, default_value = "127.0.0.1:8790")]
    pub listen: SocketAddr,

    /// Take servers here and nowhere else: GET /host answers on this address and is 404 on
    /// --listen, so who may list a server is who can reach this one. A caller here is its
    /// socket's peer, whatever --behind-proxy says.
    #[arg(long, value_name = "ADDRESS")]
    pub hosts_listen: Option<SocketAddr>,

    /// Take the caller's address from this header (for example x-forwarded-for or
    /// cf-connecting-ip), rightmost value of its last instance. Without it the header
    /// is ignored and the socket's peer is the caller.
    #[arg(long, value_name = "HEADER")]
    pub behind_proxy: Option<String>,

    /// Peers allowed to supply the caller header. Repeat to trust several networks.
    #[arg(long = "trusted-proxy", value_name = "IP-OR-CIDR", value_parser = proxy_network)]
    pub trusted_proxy: Vec<ipnet::IpNet>,

    /// A STUN server for GET /ice, as an RTCIceServer url (stun:host:port). Repeatable.
    #[arg(long = "stun", value_name = "URL")]
    pub stun: Vec<String>,

    /// Answer STUN binding requests on this UDP port, so no third party sees a
    /// player's address. Add its public url with --stun.
    #[arg(long, value_name = "PORT")]
    pub stun_port: Option<u16>,
    /// The address the STUN port is bound on (default: --listen's). STUN is UDP and
    /// cannot pass through an HTTP proxy, so behind one this must be reachable itself.
    #[arg(long, value_name = "IP")]
    pub stun_ip: Option<std::net::IpAddr>,
    /// STUN requests a minute answered for one address (STUN keeps its own table
    /// of at most --max-tracked-addrs addresses).
    #[arg(long, default_value_t = 300)]
    pub stun_per_minute: u32,

    /// File of at least 32 random bytes (or characters) that servers' phrases are made with.
    /// Without it they are made with fresh ones, so every phrase changes when the master restarts.
    #[arg(long, value_name = "PATH")]
    pub phrase_key_file: Option<PathBuf>,

    /// Let a page of this origin (https://game.example, as a browser sends it) host a game of its own, at
    /// GET /host/page on --listen. Repeatable. Without it no page can. Such a game is never listed: only the five
    /// words the master makes for it find it.
    #[arg(long = "page-origin", value_name = "ORIGIN", value_parser = origin)]
    pub page_origin: Vec<String>,
    /// A STUN server for pages that host and for their friends, as an RTCIceServer url. Repeatable. GET /ice?host=page
    /// hands these out in place of the --stun ones; plain GET /ice, which servers ask as well, never names them.
    #[arg(long = "page-ice", value_name = "URL", requires = "page_origin")]
    pub page_ice: Vec<String>,
    /// Games hosted by pages at once, in all. Apart from --max-lobbies, so they never take a server's place.
    #[arg(long, default_value_t = 200)]
    pub max_page_games: usize,
    /// Games hosted by pages at once from one address (four times as many from one IPv6 /48).
    #[arg(long, default_value_t = 2)]
    pub max_page_games_per_addr: u32,
    /// Most players a game hosted by a page may say it takes.
    #[arg(long, default_value_t = 8)]
    pub page_most: u32,
    /// Phrases nobody has that one address may ask for a minute (64 times as many from one IPv6 /48) before it
    /// is told nothing about any. Counted only with --page-origin, for --max-tracked-addrs at once.
    #[arg(long, default_value_t = 10)]
    pub wrong_words_per_minute: u32,

    /// File holding the operator's token; enables DELETE /lobbies/<id> and POST /bans.
    #[arg(long, value_name = "PATH")]
    pub admin_token_file: Option<PathBuf>,

    /// Lobbies at once, in all (sockets waiting for their hello count).
    #[arg(long, default_value_t = 2000)]
    pub max_lobbies: usize,
    /// Lobbies at once from one address.
    #[arg(long, default_value_t = 4)]
    pub max_lobbies_per_addr: u32,
    /// Lobbies at once from one IPv6 /48 (one address is a /64 there).
    #[arg(long, default_value_t = 16)]
    pub max_lobbies_per_48: u32,
    /// Host sockets opened a minute by one address.
    #[arg(long, default_value_t = 10)]
    pub registrations_per_minute: u32,
    /// Joins a minute by one address.
    #[arg(long, default_value_t = 30)]
    pub joins_per_minute: u32,
    /// Lookups (GET /, /ice, /lobbies and /lobbies/<id or code>) a minute by one address.
    #[arg(long, default_value_t = 120)]
    pub lookups_per_minute: u32,
    /// Messages a second a host may send (pings included) before its socket is closed.
    #[arg(long, default_value_t = 50)]
    pub host_messages_per_second: u32,
    /// Joins waiting on one host at once.
    #[arg(long, default_value_t = 8)]
    pub max_pending_joins: usize,
    /// Offers a second one host is passed, whoever they come from (up to max-pending-joins at once
    /// after a quiet spell): each costs its server a handshake, and many addresses can send them.
    #[arg(long, default_value_t = 4.0)]
    pub offers_per_second: f64,
    /// Open TCP connections in all.
    #[arg(long, default_value_t = 4096)]
    pub max_connections: usize,
    /// Open TCP connections from one peer (trusted proxies exempt).
    #[arg(long, default_value_t = 8)]
    pub max_connections_per_addr: u32,
    /// Open TCP connections from one IPv6 /48 (trusted proxies exempt).
    #[arg(long, default_value_t = 64)]
    pub max_connections_per_48: u32,
    /// Addresses tracked for limits at once; a new address past this is refused.
    #[arg(long, default_value_t = 100_000)]
    pub max_tracked_addrs: usize,
    /// Bans held at once.
    #[arg(long, default_value_t = 10_000)]
    pub max_bans: usize,

    /// Lobbies in one page of GET /lobbies, and the most `?limit=` may ask for.
    #[arg(long, default_value_t = 200)]
    pub page_size: usize,
    /// Bytes in one SDP (offer or answer).
    #[arg(long, default_value_t = 16 * 1024)]
    pub max_sdp: usize,
    /// Characters in a lobby's name, after cleaning.
    #[arg(long, default_value_t = 48)]
    pub max_name: usize,
    /// Characters in a lobby's about, after cleaning.
    #[arg(long, default_value_t = 200)]
    pub max_about: usize,
    /// Most players a lobby may say it takes.
    #[arg(long, default_value_t = 1000)]
    pub max_most: u32,

    /// Seconds a join waits for the host's answer.
    #[arg(long, default_value_t = 10.0, value_parser = seconds)]
    pub join_wait: f64,
    /// Seconds a lobby may stay silent before it is gone.
    #[arg(long, default_value_t = 60.0, value_parser = seconds)]
    pub silence: f64,
    /// Seconds a new host socket has to send its hello.
    #[arg(long, default_value_t = 10.0, value_parser = seconds)]
    pub hello_wait: f64,
    /// Seconds a write to a host may take before the socket is dropped.
    #[arg(long, default_value_t = 5.0, value_parser = seconds)]
    pub host_write: f64,
    /// Seconds a client has to send a request's headers.
    #[arg(long, default_value_t = 10.0, value_parser = seconds)]
    pub header_read: f64,
    /// Seconds a write to any client may make no progress before its connection is dropped.
    #[arg(long, default_value_t = 10.0, value_parser = seconds)]
    pub write_stall: f64,
    /// Seconds a request may take in all (a join's wait included).
    #[arg(long, default_value_t = 15.0, value_parser = seconds)]
    pub request: f64,
}

/// How many addresses' shares the whole IPv6 /48 around one may have: of games hosted by pages, and of wrong words.
/// One rented machine is often given a /48, 65,536 addresses as they are counted. But a phone network can have
/// strangers in one, and wrong words there stop the right ones of everybody in it: that takes far more of them.
pub const GAMES_PER_48: u32 = 4;
pub const WRONG_PER_48: u32 = 64;

/// Host sockets at once.
pub struct Sockets {
    pub in_all: usize,
    pub per_addr: u32,
    pub per_48: u32,
}

/// A wait. One that is no number, or runs past what a clock can hold, would end the task that starts it.
fn seconds(raw: &str) -> Result<f64, String> {
    const YEAR: f64 = 365.0 * 86_400.0;
    raw.parse()
        .ok()
        .filter(|s| (0.0..=YEAR).contains(s))
        .ok_or("expected seconds, from 0 to a year of them".into())
}

fn origin(raw: &str) -> Result<String, String> {
    let host = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .unwrap_or("");
    let ok = !host.is_empty()
        && host.bytes().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || matches!(b, b'.' | b'-' | b':' | b'[' | b']')
        });
    ok.then(|| raw.to_owned())
        .ok_or("expected an origin as a browser sends it, such as https://game.example".into())
}

fn proxy_network(raw: &str) -> Result<ipnet::IpNet, String> {
    raw.parse()
        .or_else(|_| raw.parse::<std::net::IpAddr>().map(ipnet::IpNet::from))
        .map_err(|_| "expected an IP address or CIDR".into())
}

impl Config {
    /// Whether any page may host a game here.
    pub fn pages_host(&self) -> bool {
        !self.page_origin.is_empty()
    }

    /// Pages have twice as many sockets as games: a host whose line died comes back beside its old one, which can
    /// take --silence to be found dead.
    pub fn sockets(&self, host: Host) -> Sockets {
        match host {
            Host::Server => Sockets {
                in_all: self.max_lobbies,
                per_addr: self.max_lobbies_per_addr,
                per_48: self.max_lobbies_per_48,
            },
            Host::Page => {
                let per_addr = self.max_page_games_per_addr.saturating_mul(2);
                Sockets {
                    in_all: self.max_page_games.saturating_mul(2),
                    per_addr,
                    per_48: per_addr.saturating_mul(GAMES_PER_48),
                }
            }
        }
    }

    /// The most players a host may say its game takes.
    pub fn most(&self, host: Host) -> u32 {
        match host {
            Host::Server => self.max_most,
            Host::Page => self.page_most,
        }
    }

    pub fn trusts_proxy(&self, ip: std::net::IpAddr) -> bool {
        let ip = ip.to_canonical();
        self.behind_proxy.is_some()
            && if self.trusted_proxy.is_empty() {
                ip.is_loopback()
            } else {
                self.trusted_proxy.iter().any(|n| n.contains(&ip))
            }
    }
}

impl Default for Config {
    fn default() -> Self {
        Config::parse_from(["village-master"])
    }
}

pub fn secs(s: f64) -> Duration {
    Duration::from_secs_f64(s.max(0.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wait_is_a_number_of_seconds() {
        let said = |v: &str| Config::try_parse_from(["village-master", &format!("--silence={v}")]);
        for (good, is) in [
            ("0", 0.0),
            ("0.5", 0.5),
            ("60", 60.0),
            ("31536000", 31_536_000.0),
        ] {
            assert_eq!(said(good).unwrap().silence, is);
        }
        for bad in ["inf", "-inf", "NaN", "-1", "1e300", "31536001", "soon", ""] {
            assert!(said(bad).is_err(), "{bad}");
        }
        for wait in [
            "join-wait",
            "hello-wait",
            "host-write",
            "header-read",
            "write-stall",
            "request",
        ] {
            assert!(Config::try_parse_from(["village-master", &format!("--{wait}=inf")]).is_err());
        }
    }

    #[test]
    fn stun_for_pages_needs_pages() {
        let said = |more: &[&str]| {
            let ice = ["village-master", "--page-ice", "stun:192.0.2.1:3478"];
            Config::try_parse_from(ice.iter().chain(more))
        };
        assert!(said(&[]).is_err());
        assert_eq!(
            said(&["--page-origin", "https://game.example"])
                .unwrap()
                .page_ice
                .len(),
            1
        );
    }

    #[test]
    fn an_origin_is_written_as_a_browser_sends_it() {
        for good in [
            "https://game.example",
            "http://localhost:5991",
            "http://[::1]:80",
        ] {
            assert_eq!(origin(good).unwrap(), good);
        }
        for bad in [
            "",
            "*",
            "null",
            "game.example",
            "https://",
            "https://game.example/",
            "https://Game.example",
            "https://*.game.example",
            "wss://game.example",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
    }
}
