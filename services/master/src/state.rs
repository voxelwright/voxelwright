//! Everything the master knows, in memory only: lobbies, joins in flight, and
//! per-address counts. One mutex; nothing is held across an await.

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

use crate::config::{Config, GAMES_PER_48, WRONG_PER_48};
use crate::phrase::{PAGE_WORDS, Phrases};
use crate::text;

pub type Shared = Arc<State>;

pub struct State {
    pub cfg: Config,
    pub admin_token: Option<[u8; 32]>,
    pub phrases: Phrases,
    inner: Mutex<Inner>,
}

#[derive(Default)]
pub struct Inner {
    /// By id, in order, so the list pages by `after=<id>`.
    pub lobbies: BTreeMap<String, Lobby>,
    pub listed: usize,
    last_stun_sweep: Option<Instant>,
    last_addr_sweep: Option<Instant>,
    last_wrong_sweep: Option<Instant>,
    pub codes: HashMap<String, String>,
    /// Ids by phrase.
    pub phrases: HashMap<String, String>,
    /// Host sockets open, with or without a hello, by `Host`.
    pub slots: [usize; 2],
    pub conns: usize,
    pub addrs: HashMap<IpAddr, Addr>,
    /// Lobby slots and connections held from each IPv6 /48, which may hold 256 /56s.
    pub groups: HashMap<[u16; 3], Group>,
    /// STUN requests per address, kept apart so UDP (whose source can be forged)
    /// can never fill the table HTTP admission reads.
    pub stun: HashMap<IpAddr, (Instant, u32)>,
    /// Phrases asked for that nobody has, per address and per IPv6 /48 (`seek`). Kept apart as well: `addrs` lets
    /// its oldest go when it is full, and here that would hand a guesser a new budget.
    wrong: HashMap<IpAddr, (Instant, u32)>,
    pub bans: HashMap<IpAddr, Instant>,
}

#[derive(Default)]
pub struct Group {
    pub slots: [u32; 2],
    pub conns: u32,
}

/// Who holds a host's socket. The two are counted apart, so players' pages can never take a server's place.
#[derive(Clone, Copy, PartialEq)]
pub enum Host {
    /// A dedicated server, at GET /host.
    Server,
    /// A player's page that hosts its own game, at GET /host/page (--page-origin).
    Page,
}

fn group_of(key: IpAddr) -> Option<[u16; 3]> {
    match key {
        IpAddr::V6(v6) => {
            let s = v6.segments();
            Some([s[0], s[1], s[2]])
        }
        IpAddr::V4(_) => None,
    }
}

/// The IPv6 /48 around an address's key, as a key of its own: the key of a single address ends with its /64.
fn block_key(key: IpAddr) -> Option<IpAddr> {
    group_of(key).map(|[a, b, c]| IpAddr::V6(Ipv6Addr::new(a, b, c, 0, 0, 0, 0, 1)))
}

/// What the master tells a host. Taking a lobby off drops its sender, which
/// closes the host's socket.
pub enum ToHost {
    Offer {
        n: u64,
        sdp: String,
    },
    /// Another socket said hello with this lobby's key.
    Replaced,
}

pub enum Reply {
    Answer(String),
    Refuse(String),
}

#[derive(Serialize, Clone)]
pub struct Record {
    pub id: String,
    pub name: String,
    pub about: String,
    pub pin: String,
    pub players: u32,
    pub most: u32,
    pub locked: bool,
    /// Unix seconds when the lobby said hello.
    pub since: u64,
    /// Three words that find this lobby whenever its server is up (phrase.rs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phrase: Option<String>,
    /// Where the server answers STUN Binding requests over UDP, for a page to time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ping: Option<SocketAddr>,
}

pub struct Lobby {
    pub host: Host,
    pub rec: Record,
    /// A page's game has one too, which finds nothing and is told to nobody.
    pub code: String,
    pub key: Option<[u8; 32]>,
    pub listed: bool,
    pub addr: IpAddr,
    pub tx: mpsc::Sender<ToHost>,
    pub pending: HashMap<u64, oneshot::Sender<Reply>>,
    pub next_n: u64,
    /// Offers this host may still be passed now, and when that was counted.
    pub offers: f64,
    pub counted: Instant,
}

impl Lobby {
    /// Takes one offer from what this host may be passed; false when it has had its share.
    pub fn take_offer(&mut self, cfg: &Config, now: Instant) -> bool {
        let since = now.duration_since(self.counted).as_secs_f64();
        self.offers =
            (self.offers + since * cfg.offers_per_second).min(cfg.max_pending_joins as f64);
        self.counted = now;
        if self.offers < 1.0 {
            return false;
        }
        self.offers -= 1.0;
        true
    }
}

/// One address's counts. Windows are fixed minutes.
pub struct Addr {
    pub slots: [u32; 2],
    pub conns: u32,
    window: Instant,
    pub registrations: u32,
    pub joins: u32,
    admin_fails: u32,
    admin_locked_until: Option<Instant>,
    pub lookups: u32,
}

impl Addr {
    /// Starts the counts again once their minute is over.
    fn roll(&mut self, now: Instant) {
        if now.duration_since(self.window) >= MINUTE {
            self.window = now;
            self.registrations = 0;
            self.joins = 0;
            self.lookups = 0;
            self.admin_fails = 0;
        }
    }

    /// Whether nothing open or locked needs this entry; its counts may still.
    fn idle(&self, now: Instant) -> bool {
        self.slots == [0; 2]
            && self.conns == 0
            && self.admin_locked_until.is_none_or(|until| until <= now)
    }

    /// Whether there is nothing left to remember.
    fn over(&self, now: Instant) -> bool {
        self.idle(now) && now.duration_since(self.window) >= MINUTE
    }
}

#[derive(Clone, Copy)]
pub enum Kind {
    Registration,
    Join,
    Lookup,
    AdminFail,
}

pub enum Refused {
    Banned,
    Limit(&'static str),
    Busy,
}

const MINUTE: Duration = Duration::from_secs(60);

impl State {
    /// `phrase_key`: what --phrase-key-file holds, or None for one made now.
    pub fn new(cfg: Config, admin_token: Option<String>, phrase_key: Option<&[u8]>) -> Shared {
        let secret = phrase_key.map(text::digest).unwrap_or_else(|| {
            let mut fresh = [0; 32];
            getrandom::fill(&mut fresh).expect("the operating system's randomness");
            fresh
        });
        Arc::new(State {
            cfg,
            phrases: Phrases::new(secret),
            admin_token: admin_token.map(|t| text::digest(t.as_bytes())),
            inner: Mutex::new(Inner::default()),
        })
    }

    pub fn lock(&self) -> MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves plain data behind; keep serving.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn operator_locked(&self, addr: IpAddr) -> bool {
        self.lock()
            .addrs
            .get(&addr)
            .and_then(|a| a.admin_locked_until)
            .is_some_and(|until| until > Instant::now())
    }

    /// Count one request of `kind` against `addr`, or say why not.
    pub fn charge(&self, addr: IpAddr, kind: Kind) -> Result<(), Refused> {
        let mut g = self.lock();
        let cfg = &self.cfg;
        let now = Instant::now();
        if !matches!(kind, Kind::AdminFail) && g.banned(addr, now) {
            return Err(Refused::Banned);
        }
        let a = g
            .addr(addr, cfg.max_tracked_addrs, now)
            .ok_or(Refused::Busy)?;
        a.roll(now);
        let (n, most, what) = match kind {
            Kind::Registration => (
                &mut a.registrations,
                cfg.registrations_per_minute,
                "registrations a minute",
            ),
            Kind::AdminFail => (&mut a.admin_fails, 5, "operator failures a minute"),
            Kind::Join => (&mut a.joins, cfg.joins_per_minute, "joins a minute"),
            Kind::Lookup => (&mut a.lookups, cfg.lookups_per_minute, "lookups a minute"),
        };
        if *n >= most {
            return Err(Refused::Limit(what));
        }
        *n += 1;
        if matches!(kind, Kind::AdminFail) && *n == most {
            a.admin_locked_until = Some(now + MINUTE);
        }
        Ok(())
    }

    /// Take a host slot for `addr`: counted until the guard drops.
    pub fn slot(self: &Arc<Self>, addr: IpAddr, host: Host) -> Result<SlotGuard, Refused> {
        let mut g = self.lock();
        let most = self.cfg.sockets(host);
        let i = host as usize;
        if g.slots[i] >= most.in_all {
            return Err(Refused::Busy);
        }
        let a = g
            .addr(addr, self.cfg.max_tracked_addrs, Instant::now())
            .ok_or(Refused::Busy)?;
        if a.slots[i] >= most.per_addr {
            return Err(Refused::Limit("lobbies from one address"));
        }
        a.slots[i] += 1;
        let group = group_of(addr);
        if let Some(k) = group {
            let gr = g.groups.entry(k).or_default();
            if gr.slots[i] >= most.per_48 {
                g.release_slot(addr, host);
                return Err(Refused::Limit("lobbies from one IPv6 /48"));
            }
            gr.slots[i] += 1;
        }
        g.slots[i] += 1;
        Ok(SlotGuard {
            state: self.clone(),
            addr,
            host,
        })
    }

    /// Admit a TCP connection from `peer`, or None to drop it.
    pub fn connection(self: &Arc<Self>, peer: IpAddr) -> Option<ConnGuard> {
        let mut g = self.lock();
        if g.conns >= self.cfg.max_connections {
            return None;
        }
        let per_addr = !self.cfg.trusts_proxy(peer);
        let key = text::addr_key(peer);
        if per_addr {
            let most = self.cfg.max_connections_per_addr;
            let a = g.addr(key, self.cfg.max_tracked_addrs, Instant::now())?;
            if a.conns >= most {
                return None;
            }
            a.conns += 1;
            if let Some(k) = group_of(key) {
                let gr = g.groups.entry(k).or_default();
                if gr.conns >= self.cfg.max_connections_per_48 {
                    if let Some(a) = g.addrs.get_mut(&key) {
                        a.conns -= 1;
                    }
                    return None;
                }
                gr.conns += 1;
            }
        }
        g.conns += 1;
        Some(ConnGuard {
            state: self.clone(),
            addr: per_addr.then_some(key),
        })
    }

    /// Forget addresses with nothing open and a window long past, and bans past their time.
    pub fn sweep(&self) {
        let mut g = self.lock();
        let now = Instant::now();
        g.addrs.retain(|_, a| !a.over(now));
        g.bans.retain(|_, until| *until > now);
        g.sweep_stun(now);
        g.sweep_wrong(now);
    }

    /// Whether to answer one STUN request from `addr` (false: over its minute's
    /// share, or too many addresses in the table at once).
    pub fn stun(&self, addr: IpAddr) -> bool {
        let mut g = self.lock();
        let now = Instant::now();
        if g.banned(addr, now) {
            return false;
        }
        if !g.stun.contains_key(&addr) && g.stun.len() >= self.cfg.max_tracked_addrs {
            g.sweep_stun(now);
            if g.stun.len() >= self.cfg.max_tracked_addrs {
                return false;
            }
        }
        let (window, n) = g.stun.entry(addr).or_insert((now, 0));
        if now.duration_since(*window) >= MINUTE {
            (*window, *n) = (now, 0);
        }
        if *n >= self.cfg.stun_per_minute {
            return false;
        }
        *n += 1;
        true
    }
}

/// Forgets the counts whose minute is over, at most once a second.
fn sweep_counts(
    counts: &mut HashMap<IpAddr, (Instant, u32)>,
    last: &mut Option<Instant>,
    now: Instant,
) {
    if last.is_some_and(|last| now.duration_since(last) < Duration::from_secs(1)) {
        return;
    }
    *last = Some(now);
    counts.retain(|_, (start, _)| now.duration_since(*start) < MINUTE);
}

impl Inner {
    fn sweep_stun(&mut self, now: Instant) {
        sweep_counts(&mut self.stun, &mut self.last_stun_sweep, now);
    }

    fn sweep_wrong(&mut self, now: Instant) {
        sweep_counts(&mut self.wrong, &mut self.last_wrong_sweep, now);
    }

    fn addr(&mut self, key: IpAddr, most: usize, now: Instant) -> Option<&mut Addr> {
        if !self.addrs.contains_key(&key) && self.addrs.len() >= most {
            if most == 0
                || self
                    .last_addr_sweep
                    .is_some_and(|last| now.duration_since(last) < Duration::from_secs(1))
            {
                return None;
            }
            self.last_addr_sweep = Some(now);
            self.addrs.retain(|_, a| !a.over(now));
            if self.addrs.len() >= most {
                let oldest = *self
                    .addrs
                    .iter()
                    .filter(|(_, a)| a.idle(now))
                    .min_by_key(|(_, a)| a.window)?
                    .0;
                self.addrs.remove(&oldest);
            }
        }
        Some(self.addrs.entry(key).or_insert(Addr {
            slots: [0; 2],
            conns: 0,
            window: now,
            registrations: 0,
            joins: 0,
            lookups: 0,
            admin_fails: 0,
            admin_locked_until: None,
        }))
    }

    fn release_slot(&mut self, addr: IpAddr, host: Host) {
        if let Some(a) = self.addrs.get_mut(&addr) {
            a.slots[host as usize] -= 1;
        }
    }

    fn forget_group(&mut self, k: [u16; 3]) {
        if self
            .groups
            .get(&k)
            .is_some_and(|g| g.slots == [0; 2] && g.conns == 0)
        {
            self.groups.remove(&k);
        }
    }

    pub fn banned(&self, addr: IpAddr, now: Instant) -> bool {
        self.bans.get(&addr).is_some_and(|until| *until > now)
            || self
                .addrs
                .get(&addr)
                .and_then(|a| a.admin_locked_until)
                .is_some_and(|until| until > now)
    }

    /// A lobby by id, code or phrase, as a page may see it: an id finds listed lobbies
    /// only, a code or a phrase finds its own lobby whether listed or not.
    pub fn find(&self, key: &str) -> Option<&str> {
        if key.contains('-') {
            return self.phrases.get(key).map(String::as_str);
        }
        if key.len() == text::CODE_LEN {
            return self.codes.get(key).map(String::as_str);
        }
        self.lobbies
            .get(key)
            .filter(|l| l.listed)
            .map(|l| l.rec.id.as_str())
    }

    /// What `find` finds for a caller at `addr`. Where pages host, a phrase nobody has costs the caller one of
    /// its few wrong ones, and with those gone it is told nothing about any phrase until its minute is over: the
    /// answer to a right one would still be an answer.
    ///
    /// No count is let go before its minute is over. So with --max-tracked-addrs of them held, whoever has none
    /// cannot be counted, and hears nothing about a page's five words, right or wrong. A server's three go on as
    /// where no page hosts: they lead to its password, and its players are not to pay for a flood of guesses.
    pub fn seek(
        &mut self,
        cfg: &Config,
        addr: IpAddr,
        key: &str,
    ) -> Result<Option<String>, Refused> {
        if !cfg.pages_host() || !key.contains('-') {
            return Ok(self.find(key).map(str::to_owned));
        }
        let now = Instant::now();
        let each = cfg.wrong_words_per_minute;
        let block = block_key(addr).map(|k| (k, each.saturating_mul(WRONG_PER_48)));
        let budgets = || [Some((addr, each)), block].into_iter().flatten();
        for (who, most) in budgets() {
            let said = match self.wrong.get(&who) {
                Some((start, n)) if now.duration_since(*start) < MINUTE => *n,
                _ => 0,
            };
            if said >= most {
                return Err(Refused::Limit("wrong words a minute"));
            }
        }
        // Room to count a wrong one everywhere it counts, before anything is looked up or counted.
        let full = |g: &Self| {
            let new = budgets().filter(|(who, _)| !g.wrong.contains_key(who));
            g.wrong.len() + new.count() > cfg.max_tracked_addrs
        };
        if full(self) {
            self.sweep_wrong(now);
        }
        let counted = !full(self);
        if !counted && key.split('-').count() == PAGE_WORDS {
            return Err(Refused::Busy);
        }
        let found = self.find(key).map(str::to_owned);
        if found.is_none() && counted {
            for (who, _) in budgets() {
                let (start, n) = self.wrong.entry(who).or_insert((now, 0));
                if now.duration_since(*start) >= MINUTE {
                    (*start, *n) = (now, 0);
                }
                *n += 1;
            }
        }
        Ok(found)
    }

    /// Whether a page at `addr` may host one more game. The game that has its key already is not counted: a host
    /// that comes back takes that one's place.
    pub fn page_room(&self, cfg: &Config, addr: IpAddr, key: &[u8; 32]) -> Result<(), Refused> {
        let (mut all, mut here, mut near) = (0, 0, 0);
        let block = group_of(addr);
        for l in self.lobbies.values() {
            if l.host == Host::Page && l.key.as_ref() != Some(key) {
                all += 1;
                here += u32::from(l.addr == addr);
                near += u32::from(block.is_some() && group_of(l.addr) == block);
            }
        }
        let each = cfg.max_page_games_per_addr;
        if all >= cfg.max_page_games {
            Err(Refused::Busy)
        } else if here >= each {
            Err(Refused::Limit("games hosted from one address"))
        } else if near >= each.saturating_mul(GAMES_PER_48) {
            Err(Refused::Limit("games hosted from one IPv6 /48"))
        } else {
            Ok(())
        }
    }

    /// A lobby by id, code or phrase, listed or not (the operator's view).
    pub fn find_any(&self, key: &str) -> Option<String> {
        if key.contains('-') {
            return self.phrases.get(key).cloned();
        }
        if key.len() == text::CODE_LEN {
            return self.codes.get(key).cloned();
        }
        self.lobbies.contains_key(key).then(|| key.to_string())
    }

    pub fn remove(&mut self, id: &str) -> Option<Lobby> {
        let l = self.lobbies.remove(id)?;
        self.listed -= usize::from(l.listed);
        self.codes.remove(&l.code);
        if let Some(p) = &l.rec.phrase {
            self.phrases.remove(p);
        }
        Some(l)
    }

    /// The phrase of `key`, taking it from the lobby that already has that key: a server whose
    /// line dropped comes back before its old socket is found silent.
    ///
    /// A page keeps the phrase its game has, also a later choice whose first has come free since: whoever has the
    /// link has that one, and `page_room` counts on the old game being gone.
    pub fn claim(&mut self, phrases: &Phrases, key: &[u8; 32], host: Host) -> Option<String> {
        if host == Host::Page {
            let mine = |l: &&Lobby| l.host == Host::Page && l.key.as_ref() == Some(key);
            if let Some(id) = self.lobbies.values().find(mine).map(|l| l.rec.id.clone()) {
                let old = self.remove(&id)?;
                let _ = old.tx.try_send(ToHost::Replaced);
                return old.rec.phrase;
            }
        }
        for turn in 0..=u8::MAX {
            let phrase = match host {
                Host::Server => phrases.of(key, turn),
                Host::Page => phrases.of_page(key, turn),
            };
            let Some(id) = self.phrases.get(&phrase).cloned() else {
                return Some(phrase);
            };
            if self
                .lobbies
                .get(&id)
                .is_some_and(|l| l.key.as_ref() == Some(key))
            {
                if let Some(old) = self.remove(&id) {
                    let _ = old.tx.try_send(ToHost::Replaced);
                }
                return Some(phrase);
            }
        }
        None
    }

    /// A fresh id and code, each unused.
    pub fn fresh(&self) -> (String, String) {
        loop {
            let id = text::random(text::ID_LEN);
            let code = text::random(text::CODE_LEN);
            if !self.lobbies.contains_key(&id) && !self.codes.contains_key(&code) {
                return (id, code);
            }
        }
    }
}

pub struct SlotGuard {
    state: Shared,
    pub addr: IpAddr,
    pub host: Host,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let mut g = self.state.lock();
        let i = self.host as usize;
        g.slots[i] -= 1;
        g.release_slot(self.addr, self.host);
        if let Some(k) = group_of(self.addr) {
            if let Some(gr) = g.groups.get_mut(&k) {
                gr.slots[i] -= 1;
            }
            g.forget_group(k);
        }
    }
}

pub struct ConnGuard {
    state: Shared,
    addr: Option<IpAddr>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut g = self.state.lock();
        g.conns -= 1;
        let Some(key) = self.addr else { return };
        if let Some(a) = g.addrs.get_mut(&key) {
            a.conns -= 1;
        }
        if let Some(k) = group_of(key) {
            if let Some(gr) = g.groups.get_mut(&k) {
                gr.conns -= 1;
            }
            g.forget_group(k);
        }
    }
}

pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Addresses are held for the counts of one minute and for what is open, and no longer.
    #[test]
    fn an_address_is_forgotten_once_its_minute_is_over() {
        let cfg = Config {
            page_origin: vec!["https://game.example".into()],
            wrong_words_per_minute: 1,
            ..Config::default()
        };
        let st = State::new(cfg, None, None);
        let ip: IpAddr = "2001:db8:1:2::".parse().unwrap();
        let wrong = "able-badger-comet-able-badger";
        let line = st.slot(ip, Host::Page).ok().unwrap();
        assert!(matches!(st.lock().seek(&st.cfg, ip, wrong), Ok(None)));
        let spent =
            |st: &Shared| matches!(st.lock().seek(&st.cfg, ip, wrong), Err(Refused::Limit(_)));
        assert!(spent(&st));
        let later = |st: &Shared| {
            let mut g = st.lock();
            (g.last_wrong_sweep, g.last_stun_sweep) = (None, None);
            for a in g.addrs.values_mut() {
                a.window = a.window.checked_sub(MINUTE).unwrap();
            }
            for (start, _) in g.wrong.values_mut() {
                *start = start.checked_sub(MINUTE).unwrap();
            }
        };
        // The next minute has its own few, swept or not.
        later(&st);
        assert!(!spent(&st) && spent(&st));
        // Only what is open is still known.
        later(&st);
        st.sweep();
        assert!(st.lock().wrong.is_empty() && st.lock().addrs.len() == 1);
        drop(line);
        st.sweep();
        assert!(st.lock().addrs.is_empty() && st.lock().groups.is_empty());
    }
}
