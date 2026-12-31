//! A host's WebSocket at GET /host: hello, welcome, now, offer, answer, refuse.
//!
//! Close codes the master uses (the reason says more, as text):
//! 4400 a message the master cannot take, 4403 taken off or refused,
//! 4408 no hello in time, or silent too long, 4409 its key said hello on another socket,
//! 4429 this address hosts as many games as it may, 4503 the master holds as many as it may (both to pages only).
//!
//! A player's page says the same at GET /host/page, where --page-origin allows it, and is held to more: never listed,
//! no code, few players, few games. A program can send any Origin, so nothing rests on that: it keeps other sites'
//! pages from using their visitors to host, and the limits are what holds against everyone else.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until, timeout};

use crate::api::{ApiError, caller_ip};
use crate::config::secs;
use crate::state::{
    Host, Kind, Lobby, Record, Refused, Reply, Shared, SlotGuard, ToHost, unix_now,
};
use crate::{phrase, text};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum FromHost {
    Hello(Hello),
    Now(Now),
    Answer { n: u64, sdp: String },
    Refuse { n: u64, why: String },
}

#[derive(Deserialize)]
struct Hello {
    proto: u32,
    name: String,
    #[serde(default)]
    about: String,
    pin: String,
    most: u32,
    #[serde(default)]
    locked: bool,
    #[serde(default = "yes")]
    listed: bool,
    /// The server's own secret for this master, which its phrase is made from.
    key: Option<String>,
    ping: Option<Ping>,
}

#[derive(Deserialize)]
struct Ping {
    port: u16,
    ip: Option<IpAddr>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
struct Now {
    players: Option<u32>,
    name: Option<String>,
    about: Option<String>,
    pin: Option<String>,
    most: Option<u32>,
    locked: Option<bool>,
    listed: Option<bool>,
}

pub async fn upgrade(
    State(st): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    take_line(st, peer, &headers, ws, Host::Server)
}

/// The same for a page that hosts its own game. Its origin comes first: a stranger's site must not use up what its
/// visitors may open.
pub async fn upgrade_page(
    State(st): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let ours = match (origins.next(), origins.next()) {
        (Some(o), None) => st
            .cfg
            .page_origin
            .iter()
            .any(|p| p.as_bytes() == o.as_bytes()),
        _ => false,
    };
    if !ours {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "no page of this origin may host here".into(),
        ));
    }
    match ws {
        Ok(ws) => take_line(st, peer, &headers, ws, Host::Page),
        Err(e) => Ok(e.into_response()),
    }
}

fn take_line(
    st: Shared,
    peer: SocketAddr,
    headers: &HeaderMap,
    ws: WebSocketUpgrade,
    host: Host,
) -> Result<Response, ApiError> {
    let ip = caller_ip(&st, headers, peer)?;
    let addr = text::addr_key(ip);
    st.charge(addr, Kind::Registration)?;
    let slot = st.slot(addr, host)?;
    let frame = 2 * st.cfg.max_sdp + 4096;
    Ok(ws
        .max_message_size(frame)
        .max_frame_size(frame)
        // tungstenite's defaults hold 128 KiB a socket for reading; a host sends
        // little, so read 4 KiB at a time and write each message straight out.
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(2 * frame)
        .on_upgrade(move |sock| run(st, sock, slot, ip))
        .into_response())
}

/// A close frame. Its reason may hold at most 123 bytes (RFC 6455 5.5), so a
/// long one is cut at a character boundary.
fn close(code: u16, why: &str) -> Message {
    let mut end = why.len().min(123);
    while !why.is_char_boundary(end) {
        end -= 1;
    }
    Message::Close(Some(CloseFrame {
        code,
        reason: Utf8Bytes::from(why[..end].to_string()),
    }))
}

fn parse(m: Message) -> Result<Option<FromHost>, String> {
    let text = match m {
        Message::Text(t) => t,
        Message::Binary(_) => return Err("send JSON text".into()),
        _ => return Ok(None),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|e| format!("not a message of proto 1: {e}"))
}

async fn send(st: &Shared, sock: &mut WebSocket, m: Message) -> bool {
    matches!(
        timeout(secs(st.cfg.host_write), sock.send(m)).await,
        Ok(Ok(()))
    )
}

async fn bye(st: &Shared, sock: &mut WebSocket, code: u16, why: &str) {
    let _ = send(st, sock, close(code, why)).await;
}

/// A lobby that is up. It goes with this, however its socket's task ends: a panic leaves no lobby behind either.
struct Up {
    st: Shared,
    id: String,
    code: String,
}

impl Drop for Up {
    fn drop(&mut self) {
        let mut g = self.st.lock();
        if g.lobbies.get(&self.id).is_some_and(|l| l.code == self.code) {
            g.remove(&self.id);
        }
    }
}

async fn run(st: Shared, mut sock: WebSocket, slot: SlotGuard, ip: IpAddr) {
    // The hello, within its time.
    let hello_by = Instant::now() + secs(st.cfg.hello_wait);
    let mut frames = 0;
    let hello = loop {
        if frames == 16 {
            return bye(&st, &mut sock, 4408, "hello frame budget exceeded").await;
        }
        frames += 1;
        let got = tokio::select! {
            m = sock.recv() => m,
            _ = sleep_until(hello_by) => return bye(&st, &mut sock, 4408, "no hello in time").await,
        };
        let Some(Ok(m)) = got else { return };
        match parse(m) {
            Ok(None) => continue,
            Ok(Some(FromHost::Hello(h))) => break h,
            Ok(Some(_)) => return bye(&st, &mut sock, 4400, "hello first").await,
            Err(why) => return bye(&st, &mut sock, 4400, &why).await,
        }
    };
    if hello.proto != 1 {
        return bye(&st, &mut sock, 4400, "this master speaks proto 1").await;
    }
    let cfg = &st.cfg;
    let page = slot.host == Host::Page;
    let listed = hello.listed && !page;
    let checked = (|| {
        let name = text::field(&hello.name, "name", cfg.max_name, false)?;
        let about = text::field(&hello.about, "about", cfg.max_about, true)?;
        let pin = text::pin(&hello.pin)?;
        let most = cfg.most(slot.host);
        if hello.most == 0 || hello.most > most {
            return Err(format!("most is not 1 to {most}"));
        }
        let key = hello.key.as_deref().map(phrase::key).transpose()?;
        if page && key.is_none() {
            return Err("a page's hello has a key, which its words are made from".into());
        }
        if page && hello.ping.is_some() {
            return Err("a page has no ping".into());
        }
        let ping = hello
            .ping
            .map(|p| text::ping(ip, p.port, p.ip))
            .transpose()?;
        Ok::<_, String>((name, about, pin, key, ping))
    })();
    let (name, about, pin, key, ping) = match checked {
        Ok(v) => v,
        Err(why) => return bye(&st, &mut sock, 4400, &why).await,
    };

    let (tx, mut rx) = mpsc::channel(st.cfg.max_pending_joins + 2);
    let made = {
        let mut g = st.lock();
        let room = match key {
            _ if g.banned(slot.addr, std::time::Instant::now()) => Err(Refused::Banned),
            Some(k) if page => g.page_room(cfg, slot.addr, &k),
            _ => Ok(()),
        };
        room.map(|()| {
            let phrase = key.and_then(|k| g.claim(&st.phrases, &k, slot.host));
            let (id, code) = g.fresh();
            let rec = Record {
                id: id.clone(),
                name,
                about,
                pin,
                players: 0,
                most: hello.most,
                locked: hello.locked,
                since: unix_now(),
                phrase: phrase.clone(),
                ping,
            };
            g.listed += usize::from(listed);
            if !page {
                g.codes.insert(code.clone(), id.clone());
            }
            if let Some(p) = &phrase {
                g.phrases.insert(p.clone(), id.clone());
            }
            g.lobbies.insert(
                id.clone(),
                Lobby {
                    host: slot.host,
                    rec,
                    code: code.clone(),
                    key,
                    listed,
                    addr: slot.addr,
                    tx,
                    pending: HashMap::new(),
                    next_n: 1,
                    offers: st.cfg.max_pending_joins as f64,
                    counted: std::time::Instant::now(),
                },
            );
            (id, code, phrase)
        })
    };
    let (id, code, phrase) = match made {
        Ok(made) => made,
        Err(Refused::Banned) => return bye(&st, &mut sock, 4403, "refused").await,
        Err(full) => {
            let ApiError(status, why) = full.into();
            return bye(&st, &mut sock, 4000 + status.as_u16(), &why).await;
        }
    };
    let up = Up {
        st: st.clone(),
        id: id.clone(),
        code: code.clone(),
    };
    // Of a page's game nothing is written down, not even that there was one.
    let mut welcome = json!({ "welcome": { "id": id } });
    if !page {
        eprintln!("lobby {id} up (listed: {listed})");
        welcome["welcome"]["code"] = code.as_str().into();
    }
    if let Some(p) = phrase {
        welcome["welcome"]["phrase"] = p.into();
    }
    let welcome = welcome.to_string();
    let why = if send(&st, &mut sock, Message::Text(welcome.into())).await {
        serve(&st, &mut sock, &id, &mut rx).await
    } else {
        "write timed out"
    };
    drop(up);
    if !page {
        eprintln!("lobby {id} gone ({why})");
    }
    drop(slot);
}

/// The lobby's life after its welcome. Returns why it ended.
async fn serve(
    st: &Shared,
    sock: &mut WebSocket,
    id: &str,
    rx: &mut mpsc::Receiver<ToHost>,
) -> &'static str {
    let silence = secs(st.cfg.silence);
    let mut heard = Instant::now();
    let (mut second, mut said) = (Instant::now(), 0u32);
    loop {
        tokio::select! {
            m = sock.recv() => {
                let Some(Ok(m)) = m else { return "socket closed" };
                heard = Instant::now();
                if heard.duration_since(second) >= Duration::from_secs(1) {
                    (second, said) = (heard, 0);
                }
                said += 1;
                if said > st.cfg.host_messages_per_second {
                    bye(st, sock, 4400, "too many messages").await;
                    return "too many messages";
                }
                let msg = match parse(m) {
                    Ok(Some(msg)) => msg,
                    Ok(None) => continue,
                    Err(why) => { bye(st, sock, 4400, &why).await; return "bad message" }
                };
                if let Err(why) = take(st, id, msg) {
                    bye(st, sock, 4400, &why).await;
                    return "bad message";
                }
            }
            cmd = rx.recv() => match cmd {
                Some(ToHost::Offer { n, sdp }) => {
                    let m = json!({ "offer": { "n": n, "sdp": sdp } }).to_string();
                    if !send(st, sock, Message::Text(m.into())).await { return "write timed out" }
                }
                Some(ToHost::Replaced) => {
                    bye(st, sock, 4409, "this server's key said hello again").await;
                    return "replaced";
                }
                // The lobby was taken off: its sender is gone with it.
                None => { bye(st, sock, 4403, "taken off by the operator").await; return "taken off" }
            },
            _ = sleep_until(heard + silence) => { bye(st, sock, 4408, "silent too long").await; return "silent" }
        }
    }
}

/// Apply one message from a host to its own lobby.
fn take(st: &Shared, id: &str, msg: FromHost) -> Result<(), String> {
    let cfg = &st.cfg;
    let mut g = st.lock();
    let Some(l) = g.lobbies.get_mut(id) else {
        return Ok(());
    };
    match msg {
        FromHost::Hello(_) => return Err("hello once".into()),
        FromHost::Now(now) => {
            // Check everything before changing anything.
            let name = now
                .name
                .as_deref()
                .map(|s| text::field(s, "name", cfg.max_name, false))
                .transpose()?;
            let about = now
                .about
                .as_deref()
                .map(|s| text::field(s, "about", cfg.max_about, true))
                .transpose()?;
            let pin = now.pin.as_deref().map(text::pin).transpose()?;
            let most = cfg.most(l.host);
            if now.most.is_some_and(|m| m == 0 || m > most) {
                return Err(format!("most is not 1 to {most}"));
            }
            if now.players.is_some_and(|p| p > most) {
                return Err(format!("players is over {most}"));
            }
            let r = &mut l.rec;
            if let Some(v) = name {
                r.name = v
            }
            if let Some(v) = about {
                r.about = v
            }
            if let Some(v) = pin {
                r.pin = v
            }
            if let Some(v) = now.most {
                r.most = v
            }
            if let Some(v) = now.players {
                r.players = v
            }
            if let Some(v) = now.locked {
                r.locked = v
            }
            // A page's game is off the list for good.
            if let Some(v) = now.listed.filter(|_| l.host == Host::Server) {
                let was = l.listed;
                l.listed = v;
                g.listed = g.listed - usize::from(was) + usize::from(v);
            }
        }
        FromHost::Answer { n, sdp } => {
            // An answer that is not an SDP still ends that join, as a refusal.
            let reply = match text::sdp(&sdp, cfg.max_sdp) {
                Ok(()) => Reply::Answer(sdp),
                Err(_) => Reply::Refuse("the host's answer was not an SDP".into()),
            };
            if let Some(w) = l.pending.remove(&n) {
                let _ = w.send(reply);
            }
        }
        FromHost::Refuse { n, why } => {
            let why =
                text::field(&why, "why", cfg.max_about, true).unwrap_or_else(|_| "refused".into());
            if let Some(w) = l.pending.remove(&n) {
                let _ = w.send(Reply::Refuse(why));
            }
        }
    }
    Ok(())
}
