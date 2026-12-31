//! The protocol end to end over real sockets: a host's WebSocket and a page's
//! HTTP, against a master on an ephemeral loopback port. Durations are short.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use village_master::config::Config;
use village_master::state::{Host, Kind, Lobby, Record, Refused, Shared, State};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const SDP: &str = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
const TOKEN: &str = "a-test-token-of-some-length";

fn cfg() -> Config {
    Config {
        join_wait: 0.5,
        silence: 0.8,
        hello_wait: 0.5,
        header_read: 0.5,
        request: 1.5,
        ..Config::default()
    }
}

struct M {
    base: String,
    ws: String,
    http: reqwest::Client,
    st: Shared,
}

async fn start(cfg: Config) -> M {
    start_with(cfg, None).await
}

async fn start_with(cfg: Config, token: Option<&str>) -> M {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let st = State::new(
        cfg,
        token.map(String::from),
        Some(b"a phrase key of the tests"),
    );
    tokio::spawn(village_master::serve(l, st.clone()));
    M {
        base: format!("http://{addr}"),
        ws: format!("ws://{addr}/host"),
        http: reqwest::Client::new(),
        st,
    }
}

fn hello(name: &str) -> Value {
    json!({ "hello": { "proto": 1, "name": name, "about": "a test lobby", "pin": "town", "most": 8, "locked": false, "listed": true } })
}

impl M {
    async fn get(&self, path: &str) -> (StatusCode, Value) {
        let r = self
            .http
            .get(format!("{}{path}", self.base))
            .send()
            .await
            .unwrap();
        let s = r.status();
        (s, r.json().await.unwrap_or(Value::Null))
    }
    async fn join(&self, key: &str, sdp: &str) -> (StatusCode, Value) {
        let r = self
            .http
            .post(format!("{}/lobbies/{key}/join", self.base))
            .json(&json!({ "sdp": sdp }))
            .send()
            .await
            .unwrap();
        let s = r.status();
        (s, r.json().await.unwrap_or(Value::Null))
    }
    async fn open(&self) -> Ws {
        connect_async(&self.ws).await.expect("host socket").0
    }
    /// A host that said hello: (socket, id, code).
    async fn host(&self, hello: Value) -> (Ws, String, String) {
        let mut ws = self.open().await;
        say(&mut ws, hello).await;
        let w = next(&mut ws).await;
        let id = w["welcome"]["id"].as_str().expect("welcome").to_string();
        let code = w["welcome"]["code"].as_str().unwrap().to_string();
        (ws, id, code)
    }
}

async fn say(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

async fn next(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("a message in time");
        match m.expect("socket open").expect("no error") {
            Message::Text(t) => return serde_json::from_str(&t).unwrap(),
            Message::Close(c) => {
                return json!({ "closed": c.map(|c| (u16::from(c.code), c.reason.to_string())) });
            }
            _ => continue,
        }
    }
}

/// The close code a host's socket ends with.
async fn closed(ws: &mut Ws) -> (u16, String) {
    let v = next(ws).await;
    let c = &v["closed"];
    (
        c[0].as_u64().unwrap_or(0) as u16,
        c[1].as_str().unwrap_or("").to_string(),
    )
}

#[tokio::test]
async fn root_and_ice() {
    let m = start(cfg()).await;
    let (s, v) = m.get("/").await;
    assert_eq!(s, 200);
    assert_eq!(v["name"], "village-master");
    assert_eq!(v["proto"], 1);
    assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(m.get("/ice").await.1, json!({ "iceServers": [] }));
    let m = start(Config {
        stun: vec!["stun:192.0.2.1:3478".into()],
        ..cfg()
    })
    .await;
    assert_eq!(
        m.get("/ice").await.1,
        json!({ "iceServers": [{ "urls": ["stun:192.0.2.1:3478"] }] })
    );
    let (s, v) = m.get("/nothing-here").await;
    assert_eq!(
        (s, v["why"].as_str()),
        (StatusCode::NOT_FOUND, Some("not found"))
    );
}

#[tokio::test]
async fn hello_welcome_and_the_list() {
    let m = start(cfg()).await;
    let (_ws, id, code) = m.host(hello("Ash Hollow")).await;
    assert_eq!(id.len(), 12);
    assert_eq!(code.len(), 20);
    let (s, v) = m.get("/lobbies").await;
    assert_eq!(s, 200);
    let l = &v["lobbies"][0];
    assert_eq!(l["id"], id.as_str());
    assert_eq!(l["name"], "Ash Hollow");
    assert_eq!(l["about"], "a test lobby");
    assert_eq!(l["pin"], "town");
    assert_eq!(l["players"], 0);
    assert_eq!(l["most"], 8);
    assert_eq!(l["locked"], false);
    assert!(l["since"].as_u64().unwrap() > 1_700_000_000);
    assert!(l.get("code").is_none() && l.get("listed").is_none());
    assert_eq!(m.get(&format!("/lobbies/{id}")).await.1, *l);
    assert_eq!(m.get(&format!("/lobbies/{code}")).await.1, *l);
    assert_eq!(
        m.get(&format!("/lobbies/{}", code.to_uppercase())).await.1,
        *l
    );
    assert_eq!(m.get("/lobbies/000000000000").await.0, 404);
}

#[tokio::test]
async fn a_private_lobby_is_found_only_by_its_code() {
    let m = start(cfg()).await;
    let mut h = hello("Quiet Room");
    h["hello"]["listed"] = json!(false);
    let (mut ws, id, code) = m.host(h).await;
    assert_eq!(
        m.get("/lobbies").await.1,
        json!({ "lobbies": [], "next": null, "hosting": true })
    );
    let (s, v) = m.get(&format!("/lobbies/{id}")).await;
    let (s0, v0) = m.get("/lobbies/zzzzzzzzzzzz").await;
    assert_eq!(
        (s, &v),
        (s0, &v0),
        "an unlisted id answers as an unknown one"
    );
    assert_eq!(s, 404);
    assert_eq!(m.get("/").await.1["lobbies"], 0);
    assert_eq!(
        m.get(&format!("/lobbies/{code}")).await.1["name"],
        "Quiet Room"
    );
    assert_eq!(m.join(&id, SDP).await, m.join("zzzzzzzzzzzz", SDP).await);
    assert_eq!(m.join(&id, SDP).await.0, 404);
    // By its code, a join goes through.
    let join = tokio::spawn({
        let (http, base, code) = (m.http.clone(), m.base.clone(), code.clone());
        async move {
            http.post(format!("{base}/lobbies/{code}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    let o = next(&mut ws).await;
    say(
        &mut ws,
        json!({ "answer": { "n": o["offer"]["n"], "sdp": SDP } }),
    )
    .await;
    assert_eq!(join.await.unwrap(), 200);
    // Listing it later through `now` shows it.
    say(&mut ws, json!({ "now": { "players": 1, "listed": true } })).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(m.get("/lobbies").await.1["lobbies"][0]["players"], 1);
}

#[tokio::test]
async fn a_join_is_one_offer_and_one_answer() {
    let m = start(cfg()).await;
    let (mut ws, id, _) = m.host(hello("Fern Gate")).await;
    let offer = format!("{SDP}a=offer-marker\r\n");
    let join = tokio::spawn({
        let (http, base, id, offer) = (m.http.clone(), m.base.clone(), id.clone(), offer.clone());
        async move {
            let r = http
                .post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": offer }))
                .send()
                .await
                .unwrap();
            (r.status(), r.json::<Value>().await.unwrap())
        }
    });
    let o = next(&mut ws).await;
    assert_eq!(o["offer"]["sdp"], offer.as_str());
    assert_eq!(o["offer"]["n"], 1);
    let answer = format!("{SDP}a=answer-marker\r\n");
    say(&mut ws, json!({ "answer": { "n": 1, "sdp": answer } })).await;
    let (s, v) = join.await.unwrap();
    assert_eq!(s, 200);
    assert_eq!(v, json!({ "sdp": answer }));
}

#[tokio::test]
async fn a_refusal_is_409_with_why() {
    let m = start(cfg()).await;
    let (mut ws, id, _) = m.host(hello("Full House")).await;
    let join = tokio::spawn({
        let (http, base, id) = (m.http.clone(), m.base.clone(), id.clone());
        async move {
            let r = http
                .post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap();
            (r.status(), r.json::<Value>().await.unwrap())
        }
    });
    let o = next(&mut ws).await;
    say(
        &mut ws,
        json!({ "refuse": { "n": o["offer"]["n"], "why": "full\u{0007}" } }),
    )
    .await;
    assert_eq!(
        join.await.unwrap(),
        (StatusCode::CONFLICT, json!({ "why": "full" }))
    );
}

#[tokio::test]
async fn a_host_that_never_answers_is_504() {
    let m = start(cfg()).await;
    let (_ws, id, _) = m.host(hello("Still Pond")).await;
    let (s, v) = m.join(&id, SDP).await;
    assert_eq!(s, StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(v["why"], "the host did not answer");
}

#[tokio::test]
async fn two_joins_at_once_each_get_their_own_answer() {
    let m = start(cfg()).await;
    let (mut ws, id, _) = m.host(hello("Twin Oaks")).await;
    let mk = |tag: &'static str| {
        let (http, base, id) = (m.http.clone(), m.base.clone(), id.clone());
        tokio::spawn(async move {
            let r = http
                .post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": format!("{SDP}a=who:{tag}\r\n") }))
                .send()
                .await
                .unwrap();
            r.json::<Value>().await.unwrap()["sdp"]
                .as_str()
                .unwrap()
                .to_string()
        })
    };
    let (a, b) = (mk("a"), mk("b"));
    let o1 = next(&mut ws).await;
    let o2 = next(&mut ws).await;
    // Answer in the other order, echoing who each offer was from.
    for o in [&o2, &o1] {
        let who = o["offer"]["sdp"]
            .as_str()
            .unwrap()
            .split("a=who:")
            .nth(1)
            .unwrap()
            .trim()
            .to_string();
        say(
            &mut ws,
            json!({ "answer": { "n": o["offer"]["n"], "sdp": format!("{SDP}a=for:{who}\r\n") } }),
        )
        .await;
    }
    assert!(a.await.unwrap().contains("a=for:a"));
    assert!(b.await.unwrap().contains("a=for:b"));
}

#[tokio::test]
async fn a_host_cannot_answer_another_lobbys_join() {
    let m = start(cfg()).await;
    let (mut a, _, _) = m.host(hello("Lobby A")).await;
    let (mut b, id_b, _) = m.host(hello("Lobby B")).await;
    let join = tokio::spawn({
        let (http, base) = (m.http.clone(), m.base.clone());
        async move {
            http.post(format!("{base}/lobbies/{id_b}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    let o = next(&mut b).await;
    // A guesses B's join number and answers it.
    say(
        &mut a,
        json!({ "answer": { "n": o["offer"]["n"], "sdp": format!("{SDP}a=from-a\r\n") } }),
    )
    .await;
    assert_eq!(join.await.unwrap(), StatusCode::GATEWAY_TIMEOUT);
}

#[tokio::test]
async fn a_silent_host_is_gone_and_now_keeps_it() {
    let m = start(cfg()).await;
    let (mut quiet, quiet_id, _) = m.host(hello("Quiet")).await;
    let (mut busy, busy_id, _) = m.host(hello("Busy")).await;
    let t0 = std::time::Instant::now();
    for _ in 0..6 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        say(&mut busy, json!({ "now": { "players": 2 } })).await;
    }
    assert_eq!(closed(&mut quiet).await, (4408, "silent too long".into()));
    assert!(t0.elapsed() >= Duration::from_millis(700));
    assert_eq!(m.get(&format!("/lobbies/{quiet_id}")).await.0, 404);
    let v = m.get(&format!("/lobbies/{busy_id}")).await.1;
    assert_eq!(v["players"], 2);
}

#[tokio::test]
async fn a_closed_socket_ends_the_lobby_and_its_joins() {
    let m = start(Config {
        join_wait: 3.0,
        ..cfg()
    })
    .await;
    let (mut ws, id, _) = m.host(hello("Short Stay")).await;
    let join = tokio::spawn({
        let (http, base, id) = (m.http.clone(), m.base.clone(), id.clone());
        async move {
            http.post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    next(&mut ws).await;
    ws.close(None).await.unwrap();
    assert_eq!(join.await.unwrap(), StatusCode::NOT_FOUND);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(m.get(&format!("/lobbies/{id}")).await.0, 404);
}

#[tokio::test]
async fn hello_rules() {
    let m = start(cfg()).await;
    // A second hello on one socket.
    let (mut ws, _, _) = m.host(hello("Once")).await;
    say(&mut ws, hello("Twice")).await;
    assert_eq!(closed(&mut ws).await, (4400, "hello once".into()));
    // Anything before the hello.
    let mut ws = m.open().await;
    say(&mut ws, json!({ "now": { "players": 1 } })).await;
    assert_eq!(closed(&mut ws).await.0, 4400);
    // Not JSON.
    let mut ws = m.open().await;
    ws.send(Message::text("{not json")).await.unwrap();
    assert_eq!(closed(&mut ws).await.0, 4400);
    // No hello in time.
    let mut ws = m.open().await;
    assert_eq!(closed(&mut ws).await, (4408, "no hello in time".into()));
    // Another proto.
    let mut ws = m.open().await;
    let mut h = hello("Future");
    h["hello"]["proto"] = json!(2);
    say(&mut ws, h).await;
    assert_eq!(closed(&mut ws).await.0, 4400);
    // A bad pin, and most of 0.
    for (k, v) in [("pin", json!("<script>")), ("most", json!(0))] {
        let mut ws = m.open().await;
        let mut h = hello("Bad");
        h["hello"][k] = v;
        say(&mut ws, h).await;
        assert_eq!(closed(&mut ws).await.0, 4400, "{k}");
    }
}

#[tokio::test]
async fn names_and_abouts_are_cleaned_then_counted() {
    let m = start(cfg()).await;
    let n48 = "n".repeat(48);
    let mut h = hello(&format!("\u{1b}\u{202E}{n48}\u{0}"));
    h["hello"]["about"] = json!("a".repeat(200));
    let (_ws, id, _) = m.host(h).await;
    let v = m.get(&format!("/lobbies/{id}")).await.1;
    assert_eq!(v["name"], n48.as_str());
    assert_eq!(v["about"].as_str().unwrap().len(), 200);
    for (k, v) in [
        ("name", "n".repeat(49)),
        ("about", "a".repeat(201)),
        ("name", "\u{7}".into()),
    ] {
        let mut ws = m.open().await;
        let mut h = hello("x");
        h["hello"][k] = json!(v);
        say(&mut ws, h).await;
        assert_eq!(closed(&mut ws).await.0, 4400, "{k} {}", v.len());
    }
    // `now` is held to the same rules, and a bad one changes nothing.
    let (mut ws, id, _) = m.host(hello("Keeps")).await;
    say(
        &mut ws,
        json!({ "now": { "players": 3, "name": "n".repeat(49) } }),
    )
    .await;
    assert_eq!(closed(&mut ws).await.0, 4400);
    let _ = id;
}

#[tokio::test]
async fn sdp_and_body_limits() {
    let m = start(cfg()).await;
    let (mut ws, id, _) = m.host(hello("Sizes")).await;
    let pad = |n: usize| format!("{SDP}a={}", "x".repeat(n - SDP.len() - 2));
    let exact = pad(16 * 1024);
    assert_eq!(exact.len(), 16 * 1024);
    let join = tokio::spawn({
        let (http, base, id, exact) = (m.http.clone(), m.base.clone(), id.clone(), exact.clone());
        async move {
            http.post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": exact }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    let o = next(&mut ws).await;
    assert_eq!(o["offer"]["sdp"].as_str().unwrap().len(), 16 * 1024);
    say(
        &mut ws,
        json!({ "answer": { "n": o["offer"]["n"], "sdp": exact } }),
    )
    .await;
    assert_eq!(join.await.unwrap(), 200);
    let (s, v) = m.join(&id, &pad(16 * 1024 + 1)).await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(v["why"], "the SDP is over 16384 bytes");
    // A body far past any SDP.
    let big = format!("{{\"sdp\":\"{}\"}}", "x".repeat(40 * 1024));
    let r = m
        .http
        .post(format!("{}/lobbies/{id}/join", m.base))
        .body(big)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // Bad JSON, the wrong shape, and something that is not an SDP.
    for body in [
        "{not json",
        "{\"offer\":1}",
        "{\"sdp\":\"hello\"}",
        "{\"sdp\":\"v=0\\u0000\"}",
    ] {
        let r = m
            .http
            .post(format!("{}/lobbies/{id}/join", m.base))
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{body}");
        assert!(r.json::<Value>().await.unwrap()["why"].is_string());
    }
    // A host's answer that is not an SDP ends the join as a refusal.
    let join = tokio::spawn({
        let (http, base, id) = (m.http.clone(), m.base.clone(), id.clone());
        async move {
            http.post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    let o = next(&mut ws).await;
    say(
        &mut ws,
        json!({ "answer": { "n": o["offer"]["n"], "sdp": "<html>" } }),
    )
    .await;
    assert_eq!(join.await.unwrap(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn a_host_message_over_the_frame_cap_closes_it() {
    let m = start(cfg()).await;
    let (mut ws, _, _) = m.host(hello("Big Talker")).await;
    let _ = ws
        .send(Message::text(format!(
            "{{\"now\":{{\"about\":\"{}\"}}}}",
            "a".repeat(64 * 1024)
        )))
        .await;
    // Message too big: tungstenite on the master's side errors and the socket ends.
    let end = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap();
    assert!(!matches!(end, Some(Ok(Message::Text(_)))));
}

#[tokio::test]
async fn limit_registrations_a_minute() {
    let m = start(Config {
        registrations_per_minute: 2,
        ..cfg()
    })
    .await;
    let _a = m.host(hello("One")).await;
    let _b = m.host(hello("Two")).await;
    match connect_async(&m.ws).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 429),
        other => panic!("expected 429, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn limit_lobbies_per_address_and_in_all() {
    let m = start(Config {
        max_lobbies_per_addr: 2,
        ..cfg()
    })
    .await;
    let _a = m.host(hello("One")).await;
    let b = m.host(hello("Two")).await;
    let status = |r: Result<_, tokio_tungstenite::tungstenite::Error>| match r {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => r.status().as_u16(),
        Ok(_) => 101,
        Err(e) => panic!("{e}"),
    };
    assert_eq!(status(connect_async(&m.ws).await.map(|_| ())), 429);
    // Closing one frees its place.
    drop(b);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(status(connect_async(&m.ws).await.map(|_| ())), 101);

    let m = start(Config {
        max_lobbies: 1,
        ..cfg()
    })
    .await;
    let _a = m.open().await; // a socket waiting for its hello holds a place too
    assert_eq!(status(connect_async(&m.ws).await.map(|_| ())), 503);
}

#[tokio::test]
async fn limit_joins_and_lookups_a_minute() {
    let m = start(Config {
        joins_per_minute: 2,
        lookups_per_minute: 3,
        ..cfg()
    })
    .await;
    for _ in 0..2 {
        assert_eq!(m.join("zzzzzzzzzzzz", SDP).await.0, 404);
    }
    let (s, v) = m.join("zzzzzzzzzzzz", SDP).await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(v["why"], "over the limit of joins a minute");
    let r = m
        .http
        .get(format!("{}/lobbies", m.base))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    m.get("/lobbies/zzzzzzzzzzzz").await;
    m.get("/lobbies/zzzzzzzzzzzzzzzzzzzz").await;
    let r = m
        .http
        .get(format!("{}/lobbies", m.base))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 429);
    assert_eq!(r.headers()["retry-after"], "60");
}

#[tokio::test]
async fn limit_joins_waiting_on_one_host() {
    let m = start(Config {
        max_pending_joins: 1,
        silence: 5.0,
        ..cfg()
    })
    .await;
    let (_ws, id, _) = m.host(hello("Narrow Door")).await;
    let first = tokio::spawn({
        let (http, base, id) = (m.http.clone(), m.base.clone(), id.clone());
        async move {
            http.post(format!("{base}/lobbies/{id}/join"))
                .json(&json!({ "sdp": SDP }))
                .send()
                .await
                .unwrap()
                .status()
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(m.join(&id, SDP).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(first.await.unwrap(), StatusCode::GATEWAY_TIMEOUT);
    // Its place is free again once the first is over.
    let again = m.join(&id, SDP).await.0;
    assert_eq!(again, StatusCode::GATEWAY_TIMEOUT);
}

/// Many addresses together are under every limit of their own, and each offer costs the host a handshake.
#[tokio::test]
async fn limit_offers_one_host_is_passed_from_everyone() {
    let m = start(Config {
        max_pending_joins: 3,
        offers_per_second: 5.0,
        joins_per_minute: 100,
        silence: 5.0,
        ..cfg()
    })
    .await;
    let (mut ws, id, _) = m.host(hello("Popular Door")).await;
    let (_other, quiet, _) = m.host(hello("Quiet Door")).await;
    // Each is answered at once, so none is left waiting: only the rate is left to refuse.
    tokio::spawn(async move {
        loop {
            let v = next(&mut ws).await;
            let n = v["offer"]["n"].clone();
            say(&mut ws, json!({ "answer": { "n": n, "sdp": SDP } })).await;
        }
    });
    for _ in 0..3 {
        assert_eq!(m.join(&id, SDP).await.0, StatusCode::OK);
    }
    assert_eq!(m.join(&id, SDP).await.0, StatusCode::SERVICE_UNAVAILABLE);
    // Another host's share is its own.
    assert_eq!(m.join(&quiet, SDP).await.0, StatusCode::GATEWAY_TIMEOUT);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(m.join(&id, SDP).await.0, StatusCode::OK);
}

async fn dropped(s: &mut TcpStream) -> bool {
    let mut buf = [0u8; 256];
    matches!(
        tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await,
        Ok(Ok(0)) | Ok(Err(_))
    )
}

#[tokio::test]
async fn limit_connections_and_slow_clients() {
    let m = start(Config {
        max_connections_per_addr: 2,
        ..cfg()
    })
    .await;
    let addr = m.base.trim_start_matches("http://").to_string();
    let mut a = TcpStream::connect(&addr).await.unwrap();
    let _b = TcpStream::connect(&addr).await.unwrap();
    let mut c = TcpStream::connect(&addr).await.unwrap();
    assert!(
        dropped(&mut c).await,
        "a third connection from one address is dropped"
    );
    // A connection that never sends its headers is closed after header_read.
    assert!(dropped(&mut a).await);
    // A body sent too slowly ends with 408.
    let mut s = TcpStream::connect(&addr).await.unwrap();
    s.write_all(b"POST /lobbies/zzzzzzzzzzzz/join HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{\"sdp\":").await.unwrap();
    let mut buf = vec![0u8; 512];
    let n = tokio::time::timeout(Duration::from_secs(3), s.read(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 408"));
}

#[tokio::test]
async fn held_host_sockets_leave_the_connection_count() {
    // A WebSocket upgrade ends hyper's connection; host sockets are counted as lobbies.
    let m = start(Config {
        max_connections_per_addr: 2,
        ..cfg()
    })
    .await;
    let _hosts = [
        m.host(hello("A")).await,
        m.host(hello("B")).await,
        m.host(hello("C")).await,
    ];
    assert_eq!(
        m.get("/lobbies").await.1["lobbies"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
}

#[tokio::test]
async fn a_flooding_host_is_closed_and_long_reasons_are_cut() {
    let m = start(Config {
        host_messages_per_second: 5,
        ..cfg()
    })
    .await;
    let (mut ws, _, _) = m.host(hello("Chatty")).await;
    for _ in 0..6 {
        say(&mut ws, json!({ "now": { "players": 1 } })).await;
    }
    assert_eq!(closed(&mut ws).await, (4400, "too many messages".into()));
    let mut ws = m.open().await;
    say(&mut ws, json!({ format!("x{}", "é".repeat(200)): {} })).await;
    let (code, why) = closed(&mut ws).await;
    assert_eq!(code, 4400);
    assert!(why.len() <= 123 && why.starts_with("not a message of proto 1"));
}

/// Behind a public address, only what can reach the hosts' own listener lists a server.
#[tokio::test]
async fn hosts_have_a_listener_of_their_own() {
    let hosts = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = hosts.local_addr().unwrap();
    let mut m = start(Config {
        hosts_listen: Some(at),
        behind_proxy: Some("x-real-ip".into()),
        ..cfg()
    })
    .await;
    tokio::spawn(village_master::serve_hosts(hosts, m.st.clone()));
    let refused = connect_async(&m.ws).await.expect_err("no /host here");
    assert!(refused.to_string().contains("404"), "{refused}");
    // And a page is told so, for the game to offer no way to host.
    let r = m
        .http
        .get(format!("{}/lobbies", m.base))
        .header("x-real-ip", "192.0.2.7")
        .send()
        .await
        .unwrap();
    assert_eq!(r.json::<Value>().await.unwrap()["hosting"], false);
    // No header names a caller there, and one that does is not believed.
    m.ws = format!("ws://{at}/host");
    let (_ws, id, _) = m.host(hello("Local")).await;
    assert_eq!(
        m.st.lock().lobbies[&id].addr,
        "127.0.0.1".parse::<std::net::IpAddr>().unwrap()
    );
    let r = m
        .http
        .get(format!("{}/lobbies/{id}", m.base))
        .header("x-real-ip", "192.0.2.7")
        .send()
        .await
        .unwrap();
    assert_eq!(r.json::<Value>().await.unwrap()["name"], "Local");
    // And that listener answers what a server asks beside it, without the header.
    let r = m
        .http
        .get(format!("http://{at}/ice"))
        .header("x-real-ip", "not an address")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
}

#[tokio::test]
async fn proxy_headers_count_only_with_the_flag() {
    // Without --behind-proxy a forged header changes nothing.
    let m = start(Config {
        lookups_per_minute: 2,
        ..cfg()
    })
    .await;
    for (i, want) in [(1, 200), (2, 200), (3, 429)] {
        let r = m
            .http
            .get(format!("{}/lobbies", m.base))
            .header("x-forwarded-for", format!("198.51.100.{i}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), want);
    }
    // With it, the rightmost value of the last header is the caller.
    let m = start(Config {
        lookups_per_minute: 1,
        behind_proxy: Some("x-forwarded-for".into()),
        ..cfg()
    })
    .await;
    let get = |xff: Vec<&'static str>| {
        let mut r = m.http.get(format!("{}/lobbies", m.base));
        for v in xff {
            r = r.header("x-forwarded-for", v);
        }
        async move { r.send().await.unwrap().status().as_u16() }
    };
    assert_eq!(get(vec![]).await, 400, "no header, no caller");
    assert_eq!(get(vec!["not an address"]).await, 400);
    assert_eq!(get(vec!["203.0.113.9, 198.51.100.1"]).await, 200);
    assert_eq!(
        get(vec!["198.51.100.1"]).await,
        429,
        "the rightmost value was counted"
    );
    assert_eq!(
        get(vec!["198.51.100.1", "198.51.100.2"]).await,
        200,
        "the last header was counted"
    );
    assert_eq!(get(vec!["2001:db8:5:6::1"]).await, 200);
    assert_eq!(
        get(vec!["2001:db8:5:6::ffff"]).await,
        429,
        "one IPv6 /64 is one caller"
    );
}

#[tokio::test]
async fn the_operator_takes_off_and_refuses() {
    // Without a token the routes are not there.
    let m = start(cfg()).await;
    let (_ws, id, _) = m.host(hello("Anyone")).await;
    let r = m
        .http
        .delete(format!("{}/lobbies/{id}", m.base))
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 404);

    let m = start_with(cfg(), Some(TOKEN)).await;
    let mut h = hello("Rude Words");
    h["hello"]["listed"] = json!(false);
    let (mut ws, id, _) = m.host(h).await;
    let r = m
        .http
        .delete(format!("{}/lobbies/{id}", m.base))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let r = m
        .http
        .delete(format!("{}/lobbies/{id}", m.base))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let r = m
        .http
        .delete(format!("{}/lobbies/{id}", m.base))
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 204, "an unlisted lobby can be taken off by id");
    assert_eq!(
        closed(&mut ws).await,
        (4403, "taken off by the operator".into())
    );

    // Refusing the address behind a lobby closes it and keeps that address out.
    let (mut ws, id, _) = m.host(hello("Again")).await;
    let r = m
        .http
        .post(format!("{}/bans", m.base))
        .bearer_auth(TOKEN)
        .json(&json!({ "lobby": id, "minutes": 10 }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.json::<Value>().await.unwrap()["lobbies_taken_off"], 1);
    assert_eq!(closed(&mut ws).await.0, 4403);
    match connect_async(&m.ws).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 403),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }
    assert_eq!(m.get("/lobbies").await.0, 403);
    // Lifting it.
    let r = m
        .http
        .post(format!("{}/bans", m.base))
        .bearer_auth(TOKEN)
        .json(&json!({ "addr": "127.0.0.1", "minutes": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(m.get("/lobbies").await.0, 200);
}

#[tokio::test]
async fn cors_is_open_without_credentials() {
    let m = start(cfg()).await;
    let r = m
        .http
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/lobbies/zzzzzzzzzzzz/join", m.base),
        )
        .header("origin", "https://example.test")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type")
        .send()
        .await
        .unwrap();
    assert!(r.status().is_success());
    assert_eq!(r.headers()["access-control-allow-origin"], "*");
    assert!(
        r.headers()
            .get("access-control-allow-credentials")
            .is_none()
    );
    let r = m
        .http
        .get(format!("{}/lobbies", m.base))
        .header("origin", "https://example.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r.headers()["access-control-allow-origin"], "*");
    assert_eq!(r.headers()["content-type"], "application/json");
}

/// Lobbies put straight into the master's state, for tests about many of them.
fn fake_lobbies(st: &Shared, n: usize, name_len: usize, pin: &str) -> Vec<String> {
    let mut g = st.lock();
    let mut ids = vec![];
    for i in 0..n {
        let (id, code) = g.fresh();
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let rec = Record {
            id: id.clone(),
            name: format!("{i:04}{}", "n".repeat(name_len.saturating_sub(4))),
            about: String::new(),
            pin: pin.into(),
            players: 0,
            most: 8,
            locked: false,
            since: 0,
            phrase: None,
            ping: None,
        };
        g.codes.insert(code.clone(), id.clone());
        let lobby = Lobby {
            host: Host::Server,
            rec,
            code,
            key: None,
            listed: true,
            addr: "192.0.2.1".parse().unwrap(),
            tx,
            pending: Default::default(),
            next_n: 1,
            offers: 0.0,
            counted: std::time::Instant::now(),
        };
        g.lobbies.insert(id.clone(), lobby);
        ids.push(id);
    }
    ids
}

#[tokio::test]
async fn the_list_pages_and_filters() {
    let m = start(Config {
        page_size: 3,
        ..cfg()
    })
    .await;
    let mut all = fake_lobbies(&m.st, 7, 10, "town");
    all.extend(fake_lobbies(&m.st, 2, 10, "sha256-abc"));
    all.sort();
    let mut seen = vec![];
    let mut after = String::new();
    loop {
        let (s, v) = m.get(&format!("/lobbies?{after}")).await;
        assert_eq!(s, 200);
        let page: Vec<String> = v["lobbies"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l["id"].as_str().unwrap().to_string())
            .collect();
        assert!(page.len() <= 3);
        seen.extend(page);
        match v["next"].as_str() {
            Some(n) => after = format!("after={n}"),
            None => break,
        }
    }
    assert_eq!(seen, all, "every listed lobby once, in id order");
    let v = m.get("/lobbies?pin=sha256-abc").await.1;
    assert_eq!(v["lobbies"].as_array().unwrap().len(), 2);
    assert!(v["next"].is_null());
    assert_eq!(
        m.get("/lobbies?limit=1").await.1["lobbies"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for bad in ["limit=0", "limit=4", "limit=x", "after=nope", "pin=%3Cb%3E"] {
        let (s, v) = m.get(&format!("/lobbies?{bad}")).await;
        assert_eq!(s, 400, "{bad}");
        assert!(v["why"].is_string());
    }
}

#[tokio::test]
async fn every_refusal_is_why_json() {
    let m = start(Config {
        join_wait: 3.0,
        request: 0.3,
        ..cfg()
    })
    .await;
    let (_ws, id, _) = m.host(hello("Slow Answers")).await;
    // 408 from the request timeout.
    let (s, v) = m.join(&id, SDP).await;
    assert_eq!(s, StatusCode::REQUEST_TIMEOUT);
    assert_eq!(v["why"], "request timeout");
    // 405 from the router, with its Allow header kept.
    let r = m
        .http
        .put(format!("{}/lobbies", m.base))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 405);
    assert!(r.headers().get("allow").is_some());
    assert!(r.json::<Value>().await.unwrap()["why"].is_string());
    // A GET /host that is not a WebSocket.
    let (s, v) = m.get("/host").await;
    assert_eq!(s, 400);
    assert!(v["why"].as_str().unwrap().contains("upgrade"), "{v}");
    // A page on another origin can read Retry-After.
    let m = start(Config {
        lookups_per_minute: 0,
        ..cfg()
    })
    .await;
    let r = m
        .http
        .get(format!("{}/lobbies", m.base))
        .header("origin", "https://example.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 429);
    assert_eq!(r.headers()["access-control-expose-headers"], "retry-after");
}

#[tokio::test]
async fn a_body_that_breaks_off_is_400_not_413() {
    let m = start(cfg()).await;
    let addr = m.base.trim_start_matches("http://").to_string();
    let mut s = TcpStream::connect(&addr).await.unwrap();
    s.write_all(b"POST /lobbies/zzzzzzzzzzzz/join HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n").await.unwrap();
    let mut buf = vec![0u8; 512];
    let n = tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf))
        .await
        .unwrap()
        .unwrap();
    let head = String::from_utf8_lossy(&buf[..n]).to_string();
    assert!(head.starts_with("HTTP/1.1 400"), "{head}");
}

#[tokio::test]
async fn a_client_that_stops_reading_loses_its_connection() {
    // header_read is long here, so only the write deadline can end the connection.
    let m = start(Config {
        page_size: 5000,
        write_stall: 0.5,
        request: 10.0,
        header_read: 10.0,
        ..cfg()
    })
    .await;
    fake_lobbies(&m.st, 5000, 48, "town");
    for l in m.st.lock().lobbies.values_mut() {
        l.rec.about = "a".repeat(200); // a page of about 1.6 MB, more than the sockets hold
    }
    let addr: std::net::SocketAddr = m.base.trim_start_matches("http://").parse().unwrap();
    let sock = tokio::net::TcpSocket::new_v4().unwrap();
    sock.set_recv_buffer_size(1024).unwrap();
    let mut s = sock.connect(addr).await.unwrap();
    s.write_all(b"GET /lobbies?limit=5000 HTTP/1.1\r\nhost: x\r\n\r\n")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(m.st.lock().conns, 1, "the answer is still being written");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(m.st.lock().conns, 0, "dropped once its writes stalled");
}

#[tokio::test]
async fn one_ipv6_48_is_capped_as_a_whole() {
    let m = start(Config {
        behind_proxy: Some("x-forwarded-for".into()),
        max_lobbies_per_addr: 1,
        max_lobbies_per_48: 3,
        ..cfg()
    })
    .await;
    let open = |xff: String| {
        let url = m.ws.clone();
        async move {
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let mut req = url.into_client_request().unwrap();
            req.headers_mut()
                .insert("x-forwarded-for", xff.parse().unwrap());
            match connect_async(req).await {
                Ok((ws, _)) => Ok(ws),
                Err(tokio_tungstenite::tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
                Err(e) => panic!("{e}"),
            }
        }
    };
    // Three /56s of one /48 hold a lobby each; a fourth is refused; another /48 is not.
    let mut held = vec![];
    for i in 1..=3 {
        held.push(open(format!("2001:db8:7:{i}00::1")).await.expect("a lobby"));
    }
    assert_eq!(open("2001:db8:7:400::1".into()).await.err(), Some(429));
    assert!(open("2001:db8:8:100::1".into()).await.is_ok());
    // Two addresses in one /56 are one caller.
    assert_eq!(open("2001:db8:7:1ff::2".into()).await.err(), Some(429));
    drop(held);
}

#[tokio::test]
async fn stun_cannot_fill_the_table_http_needs() {
    let st = State::new(
        Config {
            max_tracked_addrs: 2,
            ..cfg()
        },
        None,
        None,
    );
    for i in 0..100u8 {
        st.stun(std::net::IpAddr::from([198, 51, 100, i]));
    }
    assert!(st.connection("127.0.0.1".parse().unwrap()).is_some());
    assert!(
        st.charge(
            "127.0.0.1".parse().unwrap(),
            village_master::state::Kind::Lookup
        )
        .is_ok()
    );
}

#[tokio::test]
async fn public_status_shares_lookup_budget_and_closes_http_connection() {
    let m = start(Config {
        lookups_per_minute: 1,
        ..cfg()
    })
    .await;
    let res = m.http.get(&m.base).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["connection"], "close");
    assert_eq!(m.get("/ice").await.0, 429);
    assert!(Config::default().max_lobbies <= Config::default().max_connections / 2);
}

#[tokio::test]
async fn wrong_operator_tokens_temporarily_ban_public_reads() {
    let m = start_with(cfg(), Some(TOKEN)).await;
    for _ in 0..5 {
        assert_eq!(
            m.http
                .post(format!("{}/bans", m.base))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
    }
    assert_eq!(m.get("/").await.0, 403);
    assert_eq!(m.get("/ice").await.0, 403);
    assert_eq!(
        m.http
            .post(format!("{}/bans", m.base))
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let ip = "127.0.0.1".parse().unwrap();
    assert!(
        !m.st
            .lock()
            .banned(ip, std::time::Instant::now() + Duration::from_secs(61))
    );
}

#[tokio::test]
async fn hello_has_a_control_message_budget() {
    let m = start(Config {
        hello_wait: 60.0,
        ..cfg()
    })
    .await;
    let mut socket = m.open().await;
    for _ in 0..16 {
        socket
            .send(Message::Pong(Default::default()))
            .await
            .unwrap();
    }
    assert_eq!(closed(&mut socket).await.0, 4408);
}

#[test]
fn proxy_configuration_trusts_only_matching_peers() {
    use clap::Parser;
    let cfg = Config::parse_from([
        "master",
        "--behind-proxy",
        "x-forwarded-for",
        "--trusted-proxy",
        "192.0.2.7",
        "--trusted-proxy",
        "2001:db8::/64",
    ]);
    assert!(cfg.trusts_proxy("192.0.2.7".parse().unwrap()));
    assert!(cfg.trusts_proxy("2001:db8::3".parse().unwrap()));
    let st = State::new(cfg, None, None);
    let mut headers = axum::http::HeaderMap::new();
    headers.insert("x-forwarded-for", "192.0.2.42".parse().unwrap());
    for (peer, want) in [
        ("127.0.0.1:42", "127.0.0.1"),
        ("192.0.2.7:42", "192.0.2.42"),
    ] {
        assert_eq!(
            village_master::api::caller(&st, &headers, peer.parse().unwrap()).ok(),
            Some(want.parse().unwrap())
        );
    }
}

#[test]
fn full_tables_preserve_open_connections_and_throttle_sweeps() {
    use village_master::state::Kind;
    let st = State::new(
        Config {
            max_tracked_addrs: 2,
            ..cfg()
        },
        None,
        None,
    );
    let [a, b, c, d] = [1, 2, 3, 4].map(|last| std::net::IpAddr::from([192, 0, 2, last]));
    let _held = st.connection(a).unwrap();
    assert!(st.charge(b, Kind::Lookup).is_ok());
    assert!(st.charge(c, Kind::Lookup).is_ok());
    assert!(st.charge(d, Kind::Lookup).is_err());
    assert!(st.lock().addrs.contains_key(&a));
    assert!(!st.lock().addrs.contains_key(&b));
    assert!(st.stun(a) && st.stun(b));
    assert!(!st.stun(c));
    st.lock().stun.get_mut(&b).unwrap().0 -= Duration::from_secs(61);
    assert!(
        !st.stun(d),
        "a new source must not repeat the sweep inside the cooldown"
    );
}

/// A hello with a key, and what the welcome said.
async fn keyed(m: &M, key: &str, more: Value) -> (Ws, Value) {
    let mut h = hello("Fern Hollow");
    h["hello"]["key"] = json!(key);
    for (k, v) in more.as_object().unwrap() {
        h["hello"][k] = v.clone();
    }
    let mut ws = m.open().await;
    say(&mut ws, h).await;
    let w = next(&mut ws).await["welcome"].clone();
    (ws, w)
}

#[tokio::test]
async fn a_phrase_finds_its_server_and_outlives_the_master() {
    let (key, other) = ("0a".repeat(32), "0b".repeat(32));
    let m = start(cfg()).await;
    let (mut ws, w) = keyed(&m, &key, json!({ "listed": false })).await;
    let phrase = w["phrase"].as_str().unwrap().to_string();
    assert_eq!(phrase.split('-').count(), 3);
    let (_other, w2) = keyed(&m, &other, json!({})).await;
    assert_ne!(w2["phrase"], phrase.as_str());
    // Off the list, and found by its phrase however it was typed.
    let (s, v) = m.get(&format!("/lobbies/{}", phrase.to_uppercase())).await;
    assert_eq!((s.as_u16(), v["id"].clone()), (200, w["id"].clone()));
    assert_eq!(v["phrase"], phrase.as_str());
    assert!(v.get("key").is_none(), "a key is never shown");
    let listed = m.get("/lobbies").await.1;
    assert_eq!(listed["lobbies"].as_array().unwrap().len(), 1);
    assert_eq!(listed["lobbies"][0]["phrase"], w2["phrase"]);
    let base = m.base.clone();
    let path = format!("{base}/lobbies/{phrase}/join");
    let asked = tokio::spawn(async move {
        let r = reqwest::Client::new()
            .post(path)
            .json(&json!({ "sdp": SDP }));
        r.send().await.unwrap().status().as_u16()
    });
    let n = next(&mut ws).await["offer"]["n"].clone();
    say(&mut ws, json!({ "answer": { "n": n, "sdp": SDP } })).await;
    assert_eq!(asked.await.unwrap(), 200);
    assert_eq!(m.get("/lobbies/able-badger-comet").await.0, 404);
    // Another master with the same secret, as after a restart, says the same.
    let again = start(cfg()).await;
    assert_eq!(
        keyed(&again, &key, json!({})).await.1["phrase"],
        phrase.as_str()
    );
    // A server that sends no key has no phrase, and the reply says nothing of one.
    let (_ws, id, _) = m.host(hello("Old Server")).await;
    assert!(
        m.get(&format!("/lobbies/{id}"))
            .await
            .1
            .get("phrase")
            .is_none()
    );
}

#[tokio::test]
async fn a_server_that_says_hello_again_takes_its_own_place() {
    let m = start(cfg()).await;
    let key = "0c".repeat(32);
    let (mut old, was) = keyed(&m, &key, json!({})).await;
    let (_new, now) = keyed(&m, &key, json!({})).await;
    assert_eq!(was["phrase"], now["phrase"]);
    assert_ne!(was["id"], now["id"]);
    assert_eq!(closed(&mut old).await.0, 4409);
    let v = m.get("/lobbies").await.1;
    assert_eq!(v["lobbies"].as_array().unwrap().len(), 1);
    assert_eq!(v["lobbies"][0]["id"], now["id"]);
    // The old socket's end takes nothing of the new one's with it.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let phrase = now["phrase"].as_str().unwrap();
    assert_eq!(m.get(&format!("/lobbies/{phrase}")).await.0, 200);
}

#[tokio::test]
async fn a_key_or_a_ping_that_is_not_one_closes_the_socket() {
    let m = start(cfg()).await;
    let (_ws, w) = keyed(&m, &"0d".repeat(32), json!({ "ping": { "port": 50_000 } })).await;
    let at = format!("/lobbies/{}", w["phrase"].as_str().unwrap());
    assert_eq!(m.get(&at).await.1["ping"], "127.0.0.1:50000");
    for bad in [
        json!({ "key": "short" }),
        json!({ "key": 7 }),
        json!({ "ping": { "port": 53 } }),
        json!({ "ping": { "port": 50_000, "ip": "10.0.0.8" } }),
        json!({ "ping": { "port": 50_000, "ip": "not an address" } }),
        json!({ "ping": "203.0.113.4:50000" }),
    ] {
        let mut h = hello("Bad");
        for (k, v) in bad.as_object().unwrap() {
            h["hello"][k] = v.clone();
        }
        let mut ws = m.open().await;
        say(&mut ws, h).await;
        assert_eq!(closed(&mut ws).await.0, 4400, "{bad}");
    }
}

#[tokio::test]
async fn a_server_elsewhere_cannot_aim_pings_at_someone_else() {
    let m = start(Config {
        behind_proxy: Some("x-real-ip".into()),
        ..cfg()
    })
    .await;
    for (from, ip, want) in [
        ("9.9.9.9", "9.9.9.9", 0),
        ("9.9.9.9", "8.8.8.8", 4400),
        ("127.0.0.1", "8.8.8.8", 0),
    ] {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut r = m.ws.as_str().into_client_request().unwrap();
        r.headers_mut().insert("x-real-ip", from.parse().unwrap());
        let mut ws = connect_async(r).await.unwrap().0;
        let mut h = hello("Aimed");
        h["hello"]["ping"] = json!({ "port": 50_000, "ip": ip });
        say(&mut ws, h).await;
        assert_eq!(closed(&mut ws).await.0, want, "{from} says {ip}");
    }
}

// ── A page that hosts its own game (--page-origin) ──

const SITE: &str = "https://game.example";

/// A master where pages of SITE may host, behind a proxy that names callers.
fn pages() -> Config {
    Config {
        page_origin: vec![SITE.into()],
        behind_proxy: Some("x-real-ip".into()),
        ..cfg()
    }
}

/// What a page says first, with a key of its own.
fn page_hello(key: u8) -> Value {
    let mut h = hello("Ada's city");
    h["hello"]["key"] = json!(format!("{key:02x}").repeat(32));
    h
}

impl M {
    /// A page's line from `ip`, with these Origin headers; or the status and body it was refused with.
    async fn page_line(&self, ip: &str, origins: &[&str]) -> Result<Ws, (u16, String)> {
        use tokio_tungstenite::tungstenite::{Error, client::IntoClientRequest};
        let mut r = format!("{}/page", self.ws).into_client_request().unwrap();
        r.headers_mut().insert("x-real-ip", ip.parse().unwrap());
        for o in origins {
            r.headers_mut().append("origin", o.parse().unwrap());
        }
        match connect_async(r).await {
            Ok((ws, _)) => Ok(ws),
            Err(Error::Http(r)) => Err((
                r.status().as_u16(),
                String::from_utf8_lossy(r.body().as_deref().unwrap_or_default()).into(),
            )),
            Err(e) => panic!("{e}"),
        }
    }
    /// A page of SITE that said this hello, and the master's answer: its welcome, or {"closed": [code, why]}.
    async fn page(&self, ip: &str, hello: Value) -> (Ws, Value) {
        let mut ws = self.page_line(ip, &[SITE]).await.expect("a page's line");
        say(&mut ws, hello).await;
        let w = next(&mut ws).await;
        (ws, w.get("welcome").cloned().unwrap_or(w))
    }
    /// As `get`, asked from `ip`.
    async fn get_from(&self, ip: &str, path: &str) -> (u16, Value) {
        let r = self.http.get(format!("{}{path}", self.base));
        let r = r.header("x-real-ip", ip).send().await.unwrap();
        (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
    }
    async fn join_from(&self, ip: &str, key: &str) -> u16 {
        let r = self.http.post(format!("{}/lobbies/{key}/join", self.base));
        let r = r.header("x-real-ip", ip).json(&json!({ "sdp": SDP }));
        r.send().await.unwrap().status().as_u16()
    }
}

fn words(w: &Value) -> String {
    w["phrase"].as_str().expect("words").to_string()
}

#[tokio::test]
async fn no_page_hosts_unless_the_operator_says_so() {
    let m = start(Config {
        behind_proxy: Some("x-real-ip".into()),
        ..cfg()
    })
    .await;
    assert!(Config::default().page_origin.is_empty(), "off by default");
    // Its address answers a stranger as any other that is not there.
    let refused = m.page_line("192.0.2.1", &[SITE]).await.err().unwrap();
    assert_eq!(refused, (404, r#"{"why":"not found"}"#.into()));
    let bytes = async |path: &str| {
        let r = m
            .http
            .get(format!("{}{path}", m.base))
            .header("x-real-ip", "192.0.2.1");
        let r = r.send().await.unwrap();
        let mut headers = r.headers().clone();
        headers.remove("date");
        (r.status(), headers, r.bytes().await.unwrap())
    };
    assert_eq!(bytes("/host/page").await, bytes("/nothing-here").await);
    // And wrong words cost no more than any lookup.
    for _ in 0..30 {
        assert_eq!(
            m.get_from("192.0.2.2", "/lobbies/able-badger-comet")
                .await
                .0,
            404
        );
        assert_eq!(
            m.get_from("192.0.2.2", "/lobbies/able-badger-comet-able-badger")
                .await
                .0,
            404
        );
    }
}

#[tokio::test]
async fn only_a_page_of_an_allowed_origin_hosts() {
    let m = start(Config {
        registrations_per_minute: 1,
        ..pages()
    })
    .await;
    for origins in [
        &[][..],
        &["https://evil.example"],
        &["http://game.example"],
        &["https://game.example.evil.example"],
        &["https://game.example:8443"],
        &["https://game.example/"],
        &["null"],
        &[SITE, "https://evil.example"],
        &["https://evil.example", SITE],
    ] {
        let (status, why) = m
            .page_line("192.0.2.1", origins)
            .await
            .expect_err("refused");
        assert_eq!(status, 403, "{origins:?}");
        assert_eq!(why, r#"{"why":"no page of this origin may host here"}"#);
    }
    // Another site's page has not used up what this visitor may open.
    let (_ws, w) = m.page("192.0.2.1", page_hello(1)).await;
    assert_eq!(words(&w).split('-').count(), 5);
    assert_eq!(
        m.page_line("192.0.2.1", &[SITE]).await.err().unwrap().0,
        429
    );
    // The hosts' own listener is for servers.
    let hosts = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = hosts.local_addr().unwrap();
    tokio::spawn(village_master::serve_hosts(hosts, m.st.clone()));
    let there = M {
        base: String::new(),
        ws: format!("ws://{at}/host"),
        http: m.http.clone(),
        st: m.st.clone(),
    };
    assert_eq!(
        there.page_line("192.0.2.9", &[SITE]).await.err().unwrap().0,
        404
    );
}

#[tokio::test]
async fn a_pages_game_is_never_listed_and_only_its_words_find_it() {
    let m = start(pages()).await;
    // It asks to be listed, at first and later.
    let (mut ws, w) = m.page("192.0.2.1", page_hello(1)).await;
    say(&mut ws, json!({ "now": { "players": 3, "listed": true } })).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (id, said) = (w["id"].as_str().unwrap(), words(&w));
    assert!(w.get("code").is_none(), "words, and no other key");
    let you = "192.0.2.2";
    assert_eq!(m.get_from(you, "/lobbies").await.1["lobbies"], json!([]));
    assert_eq!(m.get_from(you, "/").await.1["lobbies"], 0);
    let nobody = m.get_from(you, "/lobbies/zzzzzzzzzzzz").await;
    assert_eq!(m.get_from(you, &format!("/lobbies/{id}")).await, nobody);
    assert_eq!(m.join_from(you, id).await, 404);
    let code = m.st.lock().lobbies[id].code.clone();
    assert_eq!(m.get_from(you, &format!("/lobbies/{code}")).await, nobody);
    // Its words do, however they were typed, and lead a friend in.
    let (s, v) = m
        .get_from(you, &format!("/lobbies/{}", said.to_uppercase()))
        .await;
    assert_eq!(
        (s, &v["name"], &v["players"]),
        (200, &json!("Ada's city"), &json!(3))
    );
    assert!(v.get("key").is_none() && v.get("ping").is_none());
    let (joined, _) = tokio::join!(m.join_from(you, &said), async {
        let n = next(&mut ws).await["offer"]["n"].clone();
        say(&mut ws, json!({ "answer": { "n": n, "sdp": SDP } })).await;
    });
    assert_eq!(joined, 200);
}

#[tokio::test]
async fn a_pages_game_takes_eight_at_most() {
    let m = start(pages()).await;
    let refused = async |change: (&str, Value)| {
        let mut h = page_hello(1);
        h["hello"][change.0] = change.1;
        m.page("192.0.2.1", h).await.1["closed"].clone()
    };
    assert_eq!(
        refused(("most", json!(9))).await,
        json!([4400, "most is not 1 to 8"])
    );
    assert_eq!(refused(("most", json!(0))).await[0], 4400);
    // It has a key to come back with, and no address of its own to show.
    assert_eq!(refused(("key", Value::Null)).await[0], 4400);
    assert_eq!(refused(("ping", json!({ "port": 50_000 }))).await[0], 4400);
    for (more, why) in [
        ("most", "most is not 1 to 8"),
        ("players", "players is over 8"),
    ] {
        let (mut ws, w) = m.page("192.0.2.2", page_hello(2)).await;
        assert_eq!(
            m.get_from("192.0.2.3", &format!("/lobbies/{}", words(&w)))
                .await
                .1["most"],
            8
        );
        say(&mut ws, json!({ "now": { more: 9 } })).await;
        assert_eq!(closed(&mut ws).await, (4400, why.into()));
    }
}

#[tokio::test]
async fn pages_host_a_few_games_an_address_and_so_many_in_all() {
    let m = start(Config {
        max_page_games: 9,
        max_lobbies: 1,
        silence: 5.0,
        ..pages()
    })
    .await;
    let code = |w: &Value| w["closed"][0].as_u64().unwrap_or(0);
    let mut held = Vec::new();
    // Two from one address, which in IPv6 is a /64; four times that from the /48 around it.
    for (i, ip) in ["2001:db8:1:1::1", "2001:db8:1:1:ffff::2"]
        .iter()
        .enumerate()
    {
        held.push(m.page(ip, page_hello(i as u8)).await);
    }
    let (_ws, w) = m.page("2001:db8:1:1::3", page_hello(2)).await;
    assert_eq!(
        w["closed"],
        json!([4429, "over the limit of games hosted from one address"])
    );
    for i in 2..8u8 {
        held.push(
            m.page(&format!("2001:db8:1:{}::1", i / 2 + 1), page_hello(i))
                .await,
        );
    }
    let (_ws, w) = m.page("2001:db8:1:9::1", page_hello(8)).await;
    assert_eq!(
        w["closed"],
        json!([4429, "over the limit of games hosted from one IPv6 /48"])
    );
    // One more fills the master, wherever the next one comes from.
    held.push(m.page("192.0.2.1", page_hello(8)).await);
    assert!(held.iter().all(|(_, w)| code(w) == 0));
    assert_eq!(code(&m.page("192.0.2.2", page_hello(9)).await.1), 4503);
    // Nobody's page has taken a server's place, and no server a page's.
    let mut r = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        m.ws.as_str(),
    )
    .unwrap();
    r.headers_mut()
        .insert("x-real-ip", "192.0.2.3".parse().unwrap());
    let mut server = connect_async(r).await.expect("the server's own place").0;
    say(&mut server, hello("The Server")).await;
    assert!(next(&mut server).await["welcome"]["code"].is_string());
    drop(held.pop());
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(code(&m.page("192.0.2.2", page_hello(9)).await.1), 0);
}

/// Sockets that never say hello are bounded too.
#[tokio::test]
async fn silent_lines_of_pages_are_counted() {
    let m = start(Config {
        max_page_games: 3,
        ..pages()
    })
    .await;
    let mut held = Vec::new();
    for _ in 0..4 {
        held.push(m.page_line("192.0.2.1", &[SITE]).await.unwrap());
    }
    assert_eq!(
        m.page_line("192.0.2.1", &[SITE]).await.err().unwrap().0,
        429
    );
    for _ in 0..2 {
        held.push(m.page_line("192.0.2.2", &[SITE]).await.unwrap());
    }
    assert_eq!(
        m.page_line("192.0.2.3", &[SITE]).await.err().unwrap().0,
        503
    );
}

/// The whole of a /48 is bounded as well, whatever its addresses have left.
#[tokio::test]
async fn silent_lines_across_one_48_are_counted() {
    let m = start(Config {
        hello_wait: 5.0,
        ..pages()
    })
    .await;
    let mut held = Vec::new();
    for i in 0..16 {
        let ip = format!("2001:db8:1:{}::1", i / 4 + 1);
        held.push(m.page_line(&ip, &[SITE]).await.unwrap());
    }
    let (status, why) = m
        .page_line("2001:db8:1:5::1", &[SITE])
        .await
        .expect_err("a 17th");
    assert_eq!(status, 429);
    assert!(why.contains("one IPv6 /48"), "{why}");
    let next_door = m.page_line("2001:db8:2:1::1", &[SITE]).await;
    assert!(next_door.is_ok(), "another /48");
    drop(held);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(m.page_line("2001:db8:1:5::1", &[SITE]).await.is_ok());
}

#[tokio::test]
async fn wrong_words_cost_whoever_guesses_and_nobody_else() {
    let m = start(Config {
        wrong_words_per_minute: 3,
        silence: 5.0,
        ..pages()
    })
    .await;
    let (_ws, w) = m.page("192.0.2.1", page_hello(1)).await;
    let right = format!("/lobbies/{}", words(&w));
    let wrong = "/lobbies/able-badger-comet-able-badger";
    let guesser = "192.0.2.66";
    // Right ones cost nothing of it, however many.
    for _ in 0..20 {
        assert_eq!(m.get_from(guesser, &right).await.0, 200);
    }
    // A lookup and a join spend the same few, of five words or a server's three.
    assert_eq!(m.get_from(guesser, wrong).await.0, 404);
    assert_eq!(m.join_from(guesser, "able-badger-comet").await, 404);
    assert_eq!(
        m.get_from(guesser, "/lobbies/able-badger-comet").await.0,
        404
    );
    // Then it hears nothing: the same answer whether it has guessed right or not.
    let spent = m.get_from(guesser, wrong).await;
    assert_eq!(
        spent,
        (
            429,
            json!({ "why": "over the limit of wrong words a minute" })
        )
    );
    assert_eq!(m.get_from(guesser, &right).await, spent);
    assert_eq!(m.join_from(guesser, &words(&w)).await, 429);
    // What is no guess goes on, there and everywhere else.
    assert_eq!(m.get_from(guesser, "/lobbies").await.0, 200);
    assert_eq!(m.get_from("192.0.2.67", &right).await.0, 200);
    assert_eq!(m.get_from("192.0.2.67", wrong).await.0, 404);
    // In IPv6 a /64 is one guesser, and strangers in the same /48 are not charged for it.
    for host in 1..=3 {
        let ip = format!("2001:db8:1:1::{host}");
        assert_eq!(m.get_from(&ip, wrong).await.0, 404);
    }
    assert_eq!(m.get_from("2001:db8:1:1::4", &right).await.0, 429);
    assert_eq!(m.get_from("2001:db8:1:2::1", &right).await.0, 200);
    // Only somebody who holds the /48 can spend what the whole of it has: 64 addresses' worth.
    for net in 2..=64 {
        for _ in 0..3 {
            let ip = format!("2001:db8:1:{net:x}::1");
            assert_eq!(m.get_from(&ip, wrong).await.0, 404, "{ip}");
        }
    }
    assert_eq!(m.get_from("2001:db8:1:99::1", &right).await.0, 429);
    assert_eq!(m.get_from("2001:db8:2:1::1", &right).await.0, 200);
}

const WRONG: &str = "able-badger-comet-able-badger";

/// A master where pages host, with room for the counts of `most` addresses and one wrong phrase for each.
async fn crowded(most: usize) -> M {
    start(Config {
        max_tracked_addrs: most,
        wrong_words_per_minute: 1,
        silence: 5.0,
        ..pages()
    })
    .await
}

impl M {
    /// What `ip` is told about a phrase: found or not, or the status it is refused with.
    fn seek(&self, ip: &str, key: &str) -> Result<bool, u16> {
        let ip = village_master::text::addr_key(ip.parse().unwrap());
        match self.st.lock().seek(&self.st.cfg, ip, key) {
            Ok(id) => Ok(id.is_some()),
            Err(Refused::Limit(_)) => Err(429),
            Err(Refused::Busy) => Err(503),
            Err(Refused::Banned) => Err(403),
        }
    }
}

#[tokio::test]
async fn a_flood_of_addresses_gives_no_guesser_a_new_budget_and_shuts_out_no_server() {
    let m = crowded(10).await;
    let (_page, w) = m.page("192.0.2.1", page_hello(1)).await;
    let right = words(&w);
    let hosts = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = hosts.local_addr().unwrap();
    tokio::spawn(village_master::serve_hosts(hosts, m.st.clone()));
    let mut server = connect_async(format!("ws://{at}/host")).await.unwrap().0;
    let mut h = hello("The Server");
    h["hello"]["key"] = json!("0e".repeat(32));
    say(&mut server, h).await;
    let of_server = words(&next(&mut server).await["welcome"]);

    assert_eq!(m.seek("198.51.100.66", WRONG), Ok(false));
    assert_eq!(m.seek("198.51.100.66", WRONG), Err(429));
    // Many more addresses than there is room for, each asking for something and guessing once.
    for i in 1..=30 {
        let ip = format!("203.0.113.{i}");
        let _ = m.st.charge(ip.parse().unwrap(), Kind::Lookup);
        let _ = m.seek(&ip, WRONG);
    }
    assert_eq!(m.seek("198.51.100.66", &right), Err(429), "still spent");
    assert_eq!(m.seek("203.0.113.1", &right), Err(429), "and so are they");
    // Whoever cannot be counted is told nothing about a page's words, right or wrong.
    assert_eq!(m.seek("198.51.100.7", &right), Err(503));
    assert_eq!(m.seek("198.51.100.7", WRONG), Err(503));
    // A server's players find it by its words, and by the list. (The table every request needs a place in is
    // another. It is full too, and then lets its oldest go for one newcomer a second, whether pages host or not.)
    assert_eq!(m.seek("198.51.100.7", &of_server), Ok(true));
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(m.get_from("198.51.100.7", "/lobbies").await.0, 200);
}

/// An IPv6 guess counts for its /64 and its /48, or it is not taken at all.
#[tokio::test]
async fn a_wrong_word_is_counted_everywhere_or_nowhere() {
    let m = crowded(1).await;
    assert_eq!(m.seek("2001:db8:1:1::1", WRONG), Err(503));
    assert_eq!(m.seek("2001:db8:1:1::1", WRONG), Err(503));
    // The one place is still free: nothing was counted by halves.
    assert_eq!(m.seek("192.0.2.7", WRONG), Ok(false));
    assert_eq!(m.seek("192.0.2.7", WRONG), Err(429));
    let m = crowded(2).await;
    assert_eq!(m.seek("2001:db8:1:1::1", WRONG), Ok(false));
    assert_eq!(m.seek("2001:db8:1:1::1", WRONG), Err(429));
}

/// Its first words were somebody else's when it came, so it has its second. Those stay its own.
#[tokio::test]
async fn a_page_with_its_second_choice_of_words_comes_back_to_them() {
    let m = start(Config {
        max_page_games: 1,
        silence: 5.0,
        ..pages()
    })
    .await;
    let first = m.st.phrases.of_page(&[1; 32], 0);
    m.st.lock().phrases.insert(first.clone(), "another".into());
    let (mut old, was) = m.page("192.0.2.1", page_hello(1)).await;
    assert_eq!(words(&was), m.st.phrases.of_page(&[1; 32], 1));
    m.st.lock().phrases.remove(&first);
    let (_back, now) = m.page("192.0.2.1", page_hello(1)).await;
    assert_eq!(m.st.lock().lobbies.len(), 1, "one key, one game");
    assert_eq!(words(&now), words(&was));
    assert_eq!(closed(&mut old).await.0, 4409);
}

/// A wait the clock cannot hold ends the socket's task just after its welcome (the flags refuse one).
#[tokio::test]
async fn a_task_that_panics_leaves_no_game_behind() {
    let m = start(Config {
        silence: f64::INFINITY,
        ..pages()
    })
    .await;
    let (_ws, w) = m.page("192.0.2.1", page_hello(1)).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let gone = m
        .get_from("192.0.2.2", &format!("/lobbies/{}", words(&w)))
        .await;
    assert_eq!(gone.0, 404);
    let g = m.st.lock();
    assert!(g.lobbies.is_empty() && g.phrases.is_empty() && g.slots == [0; 2]);
}

#[tokio::test]
async fn stun_for_pages_is_handed_out_to_who_asks_for_it() {
    let none = json!({ "iceServers": [] });
    let you = "192.0.2.2";
    let m = start(pages()).await;
    assert_eq!(m.get_from(you, "/ice").await.1, none);
    assert_eq!(m.get_from(you, "/ice?host=page").await.1, none);
    let m = start(Config {
        page_ice: vec!["stun:192.0.2.1:3478".into()],
        ..pages()
    })
    .await;
    // A server's own door asks the plain one, which stays as it was.
    assert_eq!(m.get_from(you, "/ice").await.1, none);
    assert_eq!(m.get_from(you, "/ice?host=server").await.1, none);
    assert_eq!(
        m.get_from(you, "/ice?host=page").await.1,
        json!({ "iceServers": [{ "urls": ["stun:192.0.2.1:3478"] }] })
    );
}

#[tokio::test]
async fn a_page_that_comes_back_has_its_words_again() {
    let m = start(Config {
        max_page_games: 1,
        max_page_games_per_addr: 1,
        ..pages()
    })
    .await;
    let (mut old, was) = m.page("192.0.2.1", page_hello(1)).await;
    let at = format!("/lobbies/{}", words(&was));
    // Its line died and the master has not found out: with the master full, it still takes its own place.
    let (back, now) = m.page("192.0.2.1", page_hello(1)).await;
    assert_eq!(words(&now), words(&was));
    assert_eq!(closed(&mut old).await.0, 4409);
    let id = m.get_from("192.0.2.2", &at).await.1["id"].clone();
    assert_eq!(id, now["id"]);
    // Another page gets neither its place nor its words.
    assert_eq!(
        m.page("192.0.2.3", page_hello(2)).await.1["closed"][0],
        4503
    );
    // From another address too, as when a laptop changes networks; and after the old line has closed.
    drop(back);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(m.get_from("192.0.2.2", &at).await.0, 404);
    let (_back, now) = m.page("192.0.2.4", page_hello(1)).await;
    assert_eq!(words(&now), words(&was));
}

#[tokio::test]
async fn a_pages_game_is_gone_when_a_servers_would_be_and_leaves_nothing() {
    let m = start(pages()).await;
    let (mut ws, w) = m.page("192.0.2.1", page_hello(1)).await;
    let at = format!("/lobbies/{}", words(&w));
    // Any word keeps it past --silence (0.8 s here).
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_millis(300)).await;
        say(&mut ws, json!({ "now": { "players": 1 } })).await;
    }
    assert_eq!(m.get_from("192.0.2.2", &at).await.0, 200);
    assert_eq!(closed(&mut ws).await, (4408, "silent too long".into()));
    assert_eq!(m.get_from("192.0.2.2", &at).await.0, 404);
    let (ws, _) = m.page("192.0.2.1", page_hello(2)).await;
    drop(ws);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let g = m.st.lock();
    assert!(g.lobbies.is_empty() && g.phrases.is_empty() && g.codes.is_empty());
    assert!(g.groups.is_empty() && g.slots == [0; 2] && g.listed == 0);
}
