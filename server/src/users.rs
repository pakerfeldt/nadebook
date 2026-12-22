//! Users, roles and signing in.
//!
//! Roles:
//!   admin        everything, and managing users
//!   publisher    new lineups go live at once; reviews suggestions
//!   contributor  new lineups are suggestions until an admin or publisher approves them
//!
//! Stored in <data>/users.json (readable only by the server's user):
//!   - passwords: scrypt with a random 16-byte salt per password ("scrypt:N:r:p:<salt>:<hash>"); never the password
//!   - app keys for the capture program, sign-up links and sessions: long random tokens, stored only as
//!     SHA-256 of a random 16-byte salt (kept next to it) plus the token
//!
//! A new user gets a one-time sign-up link (valid 7 days) where they choose their own password. The same
//! kind of link resets a forgotten password. Signing in sets an HttpOnly session cookie (30 days).
//!
//! API (JSON):
//!   POST   /api/auth/login              { name, password }      sign in
//!   POST   /api/auth/logout
//!   GET    /api/auth/me                 { user: { name, role, hasPassword, guideSeen } | null }
//!   POST   /api/auth/guide-seen                                 don't show the getting-started banner again
//!   POST   /api/auth/invite/check       { token }               whose sign-up link this is: { name, hasPassword }
//!   POST   /api/auth/invite             { token, password }     choose a password (signs in)
//!   POST   /api/auth/password           { current, password, deleteKeys }   change your password
//!   GET    /api/auth/keys                                       your app keys (never the keys themselves)
//!   POST   /api/auth/keys                                       a new app key: { id, key } (shown once)
//!   DELETE /api/auth/keys/<id>
//!   GET    /api/users                                           admin: everyone
//!   POST   /api/users                   { name, role }          admin: new user, returns { name, token }
//!   PATCH  /api/users/<name>            { role }                admin
//!   POST   /api/users/<name>/link                               admin: a new sign-up link (password reset)
//!   DELETE /api/users/<name>                                    admin
use crate::{config::{self, PATHS, Proxy}, http::{Req, Res}, js::{self, Fail, Slots, lock, refuse}};
use base64::{Engine, prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD}};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap, fs, io::{ErrorKind, Write}, os::unix::fs::OpenOptionsExt,
    sync::{Arc, LazyLock, Mutex, OnceLock, atomic::{AtomicBool, Ordering}}, thread::sleep, time::{Duration, Instant, SystemTime},
};
use unicode_normalization::UnicodeNormalization;

pub const ROLES: &[&str] = &["admin", "publisher", "contributor"];

const DAY: i64 = 86400;
const SESSION_DAYS: i64 = 30;
const LINK_DAYS: i64 = 7;
const DEVICE_DAYS: i64 = 365;
const COOKIE: &str = "nb_session";
/// The session cookie's name on HTTPS: with this prefix, browsers refuse one set by another site on the same domain.
const SAFE_COOKIE: &str = "__Host-nb_session";
const MAX_SESSIONS: usize = 20;
const DEVICE_COOKIE: &str = "nb_device";

// ---------- what is stored ----------

/// A token, stored as a hash.
#[derive(Clone, Serialize, Deserialize)]
pub struct Salted {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    salt: Option<String>,
    hash: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Link {
    #[serde(flatten)]
    token: Salted,
    expires: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    id: String,
    #[serde(flatten)]
    token: Salted,
    #[serde(default)]
    hint: Option<String>,
    #[serde(default)]
    created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_used: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub link: Option<Link>,
    #[serde(default)]
    pub keys: Vec<Key>,
    #[serde(default)]
    created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    guide_seen: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    devices: Vec<Salted>,
    /// Anything a newer version stored: kept.
    #[serde(flatten)]
    other: Map<String, Value>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    #[serde(flatten)]
    token: Salted,
    name: String,
    expires: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Store {
    #[serde(default)]
    pub users: Vec<User>,
    #[serde(default)]
    sessions: Vec<Session>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

impl User {
    fn new(name: String, role: &str) -> User {
        User { name, role: role.into(), password: None, link: None, keys: vec![], created: Some(js::now()), guide_seen: None, devices: vec![], other: Map::new() }
    }
    fn has_password(&self) -> bool {
        self.password.as_ref().is_some_and(|p| !p.is_empty())
    }
    fn public(&self) -> Value {
        json!({ "name": self.name, "role": self.role, "hasPassword": self.has_password(), "guideSeen": js::truthy(self.guide_seen.as_ref()) })
    }
    fn knows_device(&self, device: &str) -> bool {
        self.devices.iter().any(|d| d.is(device))
    }
    /// A new one-time sign-up link for this user (replaces any earlier one). Returns the token.
    pub fn set_link(&mut self) -> String {
        let token = new_token();
        self.link = Some(Link { token: Salted::new(&token), expires: in_days(LINK_DAYS) });
        token
    }
}

impl Store {
    pub fn find(&self, name: &str) -> Option<&User> {
        let n = same_name(name);
        self.users.iter().find(|u| same_name(&u.name) == n)
    }
    pub fn find_mut(&mut self, name: &str) -> Option<&mut User> {
        let n = same_name(name);
        self.users.iter_mut().find(|u| same_name(&u.name) == n)
    }
    pub fn is_last_admin(&self, name: &str) -> bool {
        let mut admins = self.users.iter().filter(|u| u.role == "admin");
        admins.next().is_some_and(|u| u.name == name) && admins.next().is_none()
    }
}

// ---------- tokens and passwords ----------

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0; N];
    getrandom::fill(&mut b).expect("the system's random numbers");
    b
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}
pub fn sha256(s: &str) -> String {
    hex(&Sha256::digest(s))
}
fn new_token() -> String {
    BASE64_URL_SAFE_NO_PAD.encode(random::<32>())
}
fn in_days(days: i64) -> String {
    js::in_seconds(days * DAY)
}
fn in_future(date: &str) -> bool {
    js::date_ms(date).is_some_and(|t| t > js::now_ms())
}

/// An app key: about 100 bits, easy to type: 5 groups of 4 without look-alikes (no 0/O, 1/I/L).
fn new_app_key() -> String {
    const ABC: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let c: String = random::<20>().iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    [&c[..4], &c[4..8], &c[8..12], &c[12..16], &c[16..]].join("-")
}

/// Compares without telling, by the time it takes, how much was right.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && std::hint::black_box(a.iter().zip(b).fold(0, |d, (x, y)| d | (x ^ y))) == 0
}

impl Salted {
    fn new(token: &str) -> Salted {
        let salt = hex(&random::<16>());
        Salted { hash: sha256(&format!("{salt}{token}")), salt: Some(salt) }
    }
    fn is(&self, token: &str) -> bool {
        let got = sha256(&format!("{}{token}", self.salt.as_deref().unwrap_or("")));
        same(self.hash.to_lowercase().as_bytes(), got.as_bytes())
    }
}

// scrypt cost: 64 MB and about a tenth of a second per guess. At most a few at once, so many people
// signing in (or guessing) can't use up the memory.
const LOG_N: u8 = 16;
const R: u32 = 8;
const P: u32 = 1;
static HASHING: Slots = Slots::new(4);

fn scrypt(pw: &str, salt: &[u8], (log_n, r, p): (u8, u32, u32), len: usize) -> Option<Vec<u8>> {
    let params = scrypt::Params::new(log_n, r, p).ok()?;
    let mut out = vec![0; len];
    HASHING.run(|| scrypt::scrypt(pw.as_bytes(), salt, &params, &mut out)).ok()?;
    Some(out)
}

fn hash_password(pw: &str) -> String {
    let salt = random::<16>();
    let hash = scrypt(pw, &salt, (LOG_N, R, P), 32).expect("scrypt");
    format!("scrypt:{}:{R}:{P}:{}:{}", 1u32 << LOG_N, BASE64_STANDARD.encode(salt), BASE64_STANDARD.encode(hash))
}

fn check_password(pw: &str, stored: &str) -> bool {
    let check = || {
        let [kind, n, r, p, salt, hash] = stored.split(':').collect::<Vec<_>>().try_into().ok()?;
        let n: u32 = n.parse().ok()?;
        if kind != "scrypt" || !n.is_power_of_two() || n > 1 << 18 {
            return None;
        }
        let want = BASE64_STANDARD.decode(hash).ok()?;
        let got = scrypt(pw, &BASE64_STANDARD.decode(salt).ok()?, (n.trailing_zeros() as u8, r.parse().ok()?, p.parse().ok()?), want.len())?;
        Some(same(&got, &want))
    };
    check() == Some(true)
}

/// A hash nobody knows the password of, made once.
fn nobody() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| hash_password(&new_token()))
}

// Names may use any letters (Björn, Åsa). They are stored and compared in Unicode NFC, so an "ö" typed as
// one character and one sent as "o" + combining diaeresis are the same name.
fn norm_name(name: &str) -> String {
    js::trim(&name.nfc().collect::<String>()).to_string()
}
fn same_name(name: &str) -> String {
    norm_name(name).to_lowercase()
}
fn valid_name(name: &str) -> Option<String> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N} _.-]{1,32}$").unwrap());
    Some(norm_name(name)).filter(|n| NAME.is_match(n))
}
fn good_password(v: Option<&Value>) -> Result<&str, Fail> {
    match v.and_then(Value::as_str) {
        Some(p) if js::len(p) > 200 => Err(refuse(400, "That password is too long.")),
        Some(p) if js::len(p) >= 8 => Ok(p),
        _ => Err(refuse(400, "The password must be at least 8 characters.")),
    }
}

// ---------- the store ----------

/// users.json as last read or written, and the file's time then. Everything that reads or writes it goes
/// through this lock, one at a time.
static STORE: Mutex<Option<(Arc<Store>, SystemTime)>> = Mutex::new(None);
type Cached = Option<(Arc<Store>, SystemTime)>;

/// The same between processes (the server and the `nadebook user` command): only whoever made the lock file
/// may write. One left behind by a crash is ignored after 10 seconds.
struct FileLock(std::path::PathBuf);
impl FileLock {
    fn take() -> std::io::Result<FileLock> {
        fs::create_dir_all(&PATHS.data)?;
        let file = PATHS.users.with_extension("json.lock");
        loop {
            match fs::OpenOptions::new().write(true).create_new(true).open(&file) {
                Ok(mut f) => {
                    let lock = FileLock(file);
                    write!(f, "{}", std::process::id())?;
                    return Ok(lock);
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let age = fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
            if age.is_some_and(|a| a > Duration::from_secs(10)) {
                let _ = fs::remove_file(&file);
            } else {
                sleep(Duration::from_millis(5 + random::<1>()[0] as u64 % 15));
            }
        }
    }
}
impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Re-reads users.json when another process changed it. None when there is no such file yet.
fn refresh(cached: &mut Cached) -> Result<Option<Arc<Store>>, Fail> {
    let time = match fs::metadata(&PATHS.users) {
        Ok(m) => m.modified()?,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if let Some((s, t)) = cached.as_ref().filter(|(_, t)| *t == time) {
        let _ = t;
        return Ok(Some(s.clone()));
    }
    let s = Arc::new(serde_json::from_slice::<Store>(&fs::read(&PATHS.users)?)?);
    *cached = Some((s.clone(), time));
    Ok(Some(s))
}

/// refresh(), or the first users.json of a new server. Only with the file lock.
fn refresh_or_create(cached: &mut Cached) -> Result<Arc<Store>, Fail> {
    if let Some(s) = refresh(cached)? {
        return Ok(s);
    }
    write(cached, Store::default())
}

fn write(cached: &mut Cached, mut s: Store) -> Result<Arc<Store>, Fail> {
    let Store { users, sessions, .. } = &mut s;
    sessions.retain(|x| in_future(&x.expires) && users.iter().any(|u| u.name == x.name));
    let tmp = PATHS.users.with_extension("json.tmp");
    let _ = fs::remove_file(&tmp); // so the new one gets the right permissions
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all((serde_json::to_string_pretty(&s)? + "\n").as_bytes())?;
    fs::rename(&tmp, &PATHS.users)?;
    let s = Arc::new(s);
    *cached = Some((s.clone(), fs::metadata(&PATHS.users)?.modified()?));
    Ok(s)
}

/// The users and sessions, to read. To change anything, use update().
pub fn load() -> Result<Arc<Store>, Fail> {
    let mut cached = lock(&STORE);
    if let Some(s) = refresh(&mut cached)? {
        return Ok(s);
    }
    let _file = FileLock::take()?;
    refresh_or_create(&mut cached)
}

/// Changes the store and saves it. f gets the latest store and must look up what it changes in there (not use
/// something from an earlier load()). When it fails, or saving does, nothing is changed.
pub fn update<T>(f: impl FnOnce(&mut Store) -> Result<T, Fail>) -> Result<T, Fail> {
    let mut cached = lock(&STORE);
    let _file = FileLock::take()?;
    let mut s = (*refresh_or_create(&mut cached)?).clone();
    let result = f(&mut s)?;
    write(&mut cached, s)?;
    Ok(result)
}

/// A new user with a sign-up link: (name, token).
pub fn create_user(name: &str, role: &str) -> Result<(String, String), Fail> {
    let n = valid_name(name).ok_or_else(|| refuse(400, "A name is 1 to 32 letters, digits, spaces, dots, dashes or underscores."))?;
    if !ROLES.contains(&role) {
        return Err(refuse(400, format!("The role must be one of: {}.", ROLES.join(", "))));
    }
    update(|s| {
        if s.find(&n).is_some() {
            return Err(refuse(400, format!("There is already a user called \"{n}\".")));
        }
        // Lineups of someone who had this name before, and was removed, are not theirs.
        crate::lineups::disown(&n)?;
        let mut u = User::new(n.clone(), role);
        let token = u.set_link();
        s.users.push(u);
        Ok((n, token))
    })
}

// ---------- who is asking ----------

/// The session cookie's name for this visitor.
fn cookie_name(req: &Req) -> &'static str {
    if req.https() { SAFE_COOKIE } else { COOKIE }
}

/// The user signed in on the site, if any.
pub fn identify(req: &Req) -> Result<Option<User>, Fail> {
    let Some(token) = req.cookie(cookie_name(req)) else { return Ok(None) };
    let s = load()?;
    let session = s.sessions.iter().find(|x| x.token.is(&token) && in_future(&x.expires));
    Ok(session.and_then(|x| s.find(&x.name)).cloned())
}

/// The user behind an app key, if any. Only for what the capture program needs: a key lies on a gaming PC, so
/// it must not be able to do everything its owner can.
pub fn by_key(req: &Req) -> Result<Option<User>, Fail> {
    let s = load()?;
    static BEARER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^Bearer\s+(.+)$").unwrap());
    if let Some(m) = BEARER.captures(&req.header("authorization").unwrap_or_default()) {
        let key = js::trim(&m[1]);
        let found = s.users.iter().find_map(|u| u.keys.iter().find(|k| k.hint.is_some() && k.token.is(key)).map(|k| (u, k)));
        let Some((u, k)) = found else { return Ok(None) };
        // Remember when a key was last used, at most once an hour (the program pings every few seconds).
        // Only bookkeeping: when it can't be saved, the request goes on.
        let used = k.last_used.as_deref().and_then(js::date_ms);
        if used.is_none_or(|t| js::now_ms() - t > 3_600_000) {
            let (name, id) = (u.name.clone(), k.id.clone());
            std::thread::spawn(move || {
                let saved = update(|now| {
                    if let Some(mine) = now.find_mut(&name).and_then(|u| u.keys.iter_mut().find(|k| k.id == id)) {
                        mine.last_used = Some(js::now());
                    }
                    Ok(())
                });
                if let Err(e) = saved {
                    eprintln!("[users] could not save when an app key was used: {}", e.message);
                }
            });
        }
        return Ok(Some(u.clone()));
    }
    Ok(None)
}

/// Signs in: the cookies to set. Also marks this browser as one the user has signed in from (a second,
/// long-lived cookie): it keeps working when someone else uses up the attempts for their name.
fn start_session(req: &Req, name: &str) -> Result<[String; 2], Fail> {
    let token = new_token();
    let device = update(|s| {
        let device = req.cookie(DEVICE_COOKIE).filter(|d| s.users.iter().any(|u| u.knows_device(d))).unwrap_or_else(new_token);
        let u = s.find_mut(name).ok_or_else(|| refuse(401, "Sign in first."))?;
        if !u.knows_device(&device) {
            u.devices.push(Salted::new(&device));
            let extra = u.devices.len().saturating_sub(20);
            u.devices.drain(..extra);
        }
        let name = u.name.clone();
        s.sessions.push(Session { token: Salted::new(&token), name: name.clone(), expires: in_days(SESSION_DAYS) });
        // The oldest make way.
        let mut extra = s.sessions.iter().filter(|x| x.name == name).count().saturating_sub(MAX_SESSIONS);
        s.sessions.retain(|x| x.name != name || extra == 0 || { extra -= 1; false });
        Ok(device)
    })?;
    let secure = if req.https() { "; Secure" } else { "" };
    Ok([
        format!("{}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{secure}", cookie_name(req), SESSION_DAYS * DAY),
        format!("{DEVICE_COOKIE}={device}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age={}{secure}", DEVICE_DAYS * DAY),
    ])
}

// ---------- slowing down guessing ----------

// Attempts in the last 15 minutes, counted per IP, per name from one IP, and per name from everywhere (with a
// higher limit). A browser the user signed in from before has its own count, so nobody can lock a user out of
// it by guessing wrong elsewhere.
static ATTEMPTS: LazyLock<Mutex<HashMap<String, Vec<Instant>>>> = LazyLock::new(Default::default);
const WINDOW: Duration = Duration::from_secs(15 * 60);
const LIMIT: usize = 10;
const NAME_LIMIT: usize = 50;

struct Attempt(Vec<String>, Instant);

/// Counts an attempt before it is checked, so many at once can't slip past the limit. Fails when there have
/// been too many. Take it back with undo() when it turns out right.
fn attempt(keys: Vec<String>) -> Result<Attempt, Fail> {
    let mut all = lock(&ATTEMPTS);
    if all.len() > 5000 {
        all.retain(|_, t| t.iter().any(|t| t.elapsed() < WINDOW));
    }
    for k in &keys {
        let limit = if k.starts_with("anyip:") { NAME_LIMIT } else { LIMIT };
        if all.get(k).is_some_and(|t| t.iter().filter(|t| t.elapsed() < WINDOW).count() >= limit) {
            return Err(refuse(429, "Too many attempts. Try again in a few minutes."));
        }
    }
    let now = Instant::now();
    for k in &keys {
        let times = all.entry(k.clone()).or_default();
        times.retain(|t| t.elapsed() < WINDOW);
        times.push(now);
    }
    Ok(Attempt(keys, now))
}
impl Attempt {
    fn undo(self) {
        let mut all = lock(&ATTEMPTS);
        for k in &self.0 {
            if let Some(times) = all.get_mut(k) {
                if let Some(i) = times.iter().position(|t| *t == self.1) {
                    times.remove(i);
                }
                if times.is_empty() {
                    all.remove(k);
                }
            }
        }
    }
}
/// Every wrong guess costs time.
fn wrong(status: u16, message: &str) -> Fail {
    sleep(Duration::from_millis(400));
    refuse(status, message)
}

/// Anyone can send forwarding headers, so they only count when NADEBOOK_PROXY says there is a proxy.
fn client_ip(req: &Req) -> String {
    let (cf, xff) = (req.header("cf-connecting-ip"), req.header("x-forwarded-for"));
    let ip = match config::proxy() {
        Proxy::Cloudflare => cf,
        Proxy::Forwarded => xff.and_then(|f| f.split(',').next_back().map(String::from)), // the last one is the proxy's own
        Proxy::None => {
            static WARNED: AtomicBool = AtomicBool::new(false);
            if (cf.is_some() || xff.is_some()) && !WARNED.swap(true, Ordering::Relaxed) {
                eprintln!("[users] Requests come through a proxy, but NADEBOOK_PROXY is not set: everyone shares one sign-in limit. Set it to \"cloudflare\" or \"forwarded\" (see README.md).");
            }
            None
        }
    };
    let ip = ip.map(|i| js::cut(i.trim(), 64)).unwrap_or_else(|| req.peer.clone());
    // One IPv6 connection has a whole /64 of addresses to pick from: count those together.
    match ip.parse::<std::net::IpAddr>().map(|i| i.to_canonical()) {
        Ok(std::net::IpAddr::V6(v6)) => { let s = v6.segments(); format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3]) }
        Ok(v4) => v4.to_string(),
        Err(_) => ip,
    }
}

// ---------- the API ----------

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    let p = req.path();
    if !p.starts_with("/api/auth/") && p != "/api/users" && !p.starts_with("/api/users/") {
        return Ok(None);
    }
    answer(req, p).map(Some)
}

fn answer(req: &Req, p: &str) -> Result<Res, Fail> {
    let s = load()?;
    let me = identify(req)?;
    let m = req.method.as_str();
    let ok = || Ok(Res::json(200, json!({ "ok": true })));
    let log = |m: String| js::log(m);

    // --- signing in and out ---
    match (m, p) {
        ("POST", "/api/auth/login") => {
            let data = req.json()?;
            let name = js::text(data.get("name"));
            let n = js::cut(&same_name(&name), 64);
            let ip = client_ip(req);
            let u = s.find(&name);
            let known = u.filter(|u| req.cookie(DEVICE_COOKIE).is_some_and(|d| u.knows_device(&d)));
            let tried = attempt(match known {
                Some(u) => vec![format!("device:{}", u.name)],
                None => vec![format!("ip:{ip}"), format!("name:{n}@{ip}"), format!("anyip:{n}")],
            })?;
            // Without such a user, check something anyway: the time it takes must not tell who exists.
            let stored = u.filter(|u| u.has_password()).and_then(|u| u.password.as_deref());
            let right = check_password(&js::text(data.get("password")), stored.unwrap_or_else(|| nobody()));
            let Some(u) = u.filter(|_| right && stored.is_some()) else { return Err(wrong(401, "Wrong name or password.")) };
            tried.undo();
            let [a, b] = start_session(req, &u.name)?;
            log(format!("[users] {} signed in", u.name));
            return Ok(Res::json(200, json!({ "user": u.public() })).with("set-cookie", a).with("set-cookie", b));
        }
        ("POST", "/api/auth/logout") => {
            let name = cookie_name(req);
            if let Some(token) = req.cookie(name) {
                update(|now| { now.sessions.retain(|x| !x.token.is(&token)); Ok(()) })?;
            }
            return Ok(Res::json(200, json!({ "ok": true })).with("set-cookie", format!("{name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}", if req.https() { "; Secure" } else { "" })));
        }
        ("GET", "/api/auth/me") => return Ok(Res::json(200, json!({ "user": me.map(|u| u.public()) }))),

        // --- sign-up links ---
        ("POST", "/api/auth/invite" | "/api/auth/invite/check") => {
            let tried = attempt(vec![format!("link:{}", client_ip(req))])?;
            let data = req.json()?; // the token is never in an address: those end up in logs
            let token = js::text(data.get("token"));
            let usable = |u: &User| u.link.as_ref().is_some_and(|l| l.token.is(&token) && in_future(&l.expires));
            const EXPIRED: &str = "This link has expired or was already used. Ask an admin for a new one.";
            let Some(u) = s.users.iter().find(|u| usable(u)) else { return Err(wrong(404, EXPIRED)) };
            tried.undo();
            if p.ends_with("/check") {
                return Ok(Res::json(200, json!({ "name": u.name, "hasPassword": u.has_password() })));
            }
            let password = hash_password(good_password(data.get("password"))?);
            let user = update(|now| {
                let mine = now.users.iter_mut().find(|u| usable(u)).ok_or_else(|| refuse(404, EXPIRED))?; // still there: a link works once
                if mine.has_password() {
                    mine.keys.clear(); // a reset: whoever got in before must not get in with a key either
                }
                mine.password = Some(password);
                mine.link = None;
                mine.devices.clear();
                let mine = mine.clone();
                now.sessions.retain(|x| x.name != mine.name); // a reset signs out everywhere else
                Ok(mine)
            })?;
            let [a, b] = start_session(req, &user.name)?;
            log(format!("[users] {} set a password", user.name));
            return Ok(Res::json(200, json!({ "user": user.public() })).with("set-cookie", a).with("set-cookie", b));
        }
        _ => {}
    }

    let Some(me) = me else { return Err(refuse(401, "Sign in first.")) };

    // --- your own account ---
    match (m, p) {
        ("POST", "/api/auth/password") => {
            let data = req.json()?;
            let tried = attempt(vec![format!("password:{}", me.name)])?;
            let stored = me.password.as_deref().unwrap_or("");
            if !check_password(&js::text(data.get("current")), stored) {
                return Err(wrong(400, "Your current password is wrong."));
            }
            tried.undo();
            let hashed = hash_password(good_password(data.get("password"))?);
            let token = req.cookie(cookie_name(req));
            update(|now| {
                let mine = mine(now, &me)?;
                mine.password = Some(hashed);
                mine.link = None; // an unused reset link would still let someone in
                if js::truthy(data.get("deleteKeys")) {
                    mine.keys.clear();
                }
                // Signs out everywhere but here.
                now.sessions.retain(|x| x.name != me.name || token.as_ref().is_some_and(|t| x.token.is(t)));
                Ok(())
            })?;
            return ok();
        }
        ("POST", "/api/auth/guide-seen") => {
            if !js::truthy(me.guide_seen.as_ref()) {
                update(|now| { mine(now, &me)?.guide_seen = Some(json!(js::now())); Ok(()) })?;
            }
            return ok();
        }
        ("GET", "/api/auth/keys") => {
            let keys: Vec<_> = me.keys.iter().map(|k| json!({ "id": k.id, "hint": k.hint, "created": k.created, "lastUsed": k.last_used })).collect();
            return Ok(Res::json(200, json!({ "keys": keys })));
        }
        ("POST", "/api/auth/keys") => {
            let (id, key) = (hex(&random::<4>()), new_app_key());
            update(|now| {
                let mine = mine(now, &me)?;
                if mine.keys.len() >= 10 {
                    return Err(refuse(400, "You have 10 app keys already. Delete one first."));
                }
                mine.keys.push(Key { id: id.clone(), token: Salted::new(&key), hint: Some(key[key.len() - 4..].into()), created: Some(js::now()), last_used: None });
                Ok(())
            })?;
            log(format!("[users] {} made an app key", me.name));
            return Ok(Res::json(200, json!({ "id": id, "key": key })));
        }
        ("DELETE", _) if p.strip_prefix("/api/auth/keys/").is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) => {
            let id = &p["/api/auth/keys/".len()..];
            update(|now| { mine(now, &me)?.keys.retain(|k| k.id != id); Ok(()) })?;
            return ok();
        }
        _ => {}
    }

    // --- managing users (admin) ---
    if p == "/api/users" || p.starts_with("/api/users/") {
        if me.role != "admin" {
            return Err(refuse(403, "Only an admin can do that."));
        }
        if p == "/api/users" && m == "GET" {
            let users: Vec<_> = s.users.iter().map(|u| json!({
                "name": u.name, "role": u.role, "hasPassword": u.has_password(), "created": u.created,
                "linkPending": u.link.as_ref().is_some_and(|l| in_future(&l.expires)), "keys": u.keys.len(),
            })).collect();
            return Ok(Res::json(200, json!({ "users": users })));
        }
        if p == "/api/users" && m == "POST" {
            let data = req.json()?;
            let role = js::text(data.get("role"));
            let (name, token) = create_user(&js::text(data.get("name")), &role)?;
            log(format!("[users] {} added {name} ({role})", me.name));
            return Ok(Res::json(200, json!({ "name": name, "token": token })));
        }
        let rest = p.strip_prefix("/api/users/").unwrap_or("");
        let (who, link) = rest.strip_suffix("/link").map_or((rest, false), |w| (w, true));
        if !who.is_empty() && !who.contains('/') {
            let who = percent_encoding::percent_decode_str(who).decode_utf8().unwrap_or_default();
            let no_such = || refuse(404, "No such user.");
            if link && m == "POST" {
                let (name, token) = update(|now| {
                    let u = now.find_mut(&who).ok_or_else(no_such)?;
                    Ok((u.name.clone(), u.set_link()))
                })?;
                return Ok(Res::json(200, json!({ "name": name, "token": token })));
            }
            if !link && m == "PATCH" {
                let role = js::text(req.json()?.get("role"));
                if !ROLES.contains(&role.as_str()) {
                    return Err(refuse(400, "Unknown role."));
                }
                let name = update(|now| {
                    let name = now.find(&who).ok_or_else(no_such)?.name.clone();
                    if role != "admin" && now.is_last_admin(&name) {
                        return Err(refuse(400, "There has to be at least one admin."));
                    }
                    now.find_mut(&name).ok_or_else(no_such)?.role = role.clone();
                    Ok(name)
                })?;
                log(format!("[users] {} made {name} {role}", me.name));
                return ok();
            }
            if !link && m == "DELETE" {
                let name = update(|now| {
                    let name = now.find(&who).ok_or_else(no_such)?.name.clone();
                    if name == me.name {
                        return Err(refuse(400, "You cannot remove yourself."));
                    }
                    if now.is_last_admin(&name) {
                        return Err(refuse(400, "There has to be at least one admin."));
                    }
                    now.users.retain(|u| u.name != name);
                    Ok(name)
                })?;
                log(format!("[users] {} removed {name}", me.name));
                return ok();
            }
        }
    }
    Err(refuse(404, "not found"))
}

fn mine<'a>(now: &'a mut Store, me: &User) -> Result<&'a mut User, Fail> {
    now.find_mut(&me.name).ok_or_else(|| refuse(401, "Sign in first."))
}

// ---------- what a user may do with a lineup ----------

pub fn can_review(u: Option<&User>) -> bool {
    u.is_some_and(|u| u.role == "admin" || u.role == "publisher")
}
fn pending(l: &Map<String, Value>) -> bool {
    l.get("status").is_some_and(|s| s == "pending")
}
/// Whether it's this user's lineup. (authorGone: by someone else who had the same name before.)
pub fn wrote(u: &User, l: &Map<String, Value>) -> bool {
    l.get("author").is_some_and(|a| *a == u.name) && !js::truthy(l.get("authorGone"))
}
/// Suggestions (status "pending") are only visible to their author and to reviewers.
pub fn can_see(u: Option<&User>, l: &Map<String, Value>) -> bool {
    !pending(l) || can_review(u) || u.is_some_and(|u| wrote(u, l))
}
/// Edit: admins anything; reviewers any suggestion; authors their own (contributors only while it waits for review).
pub fn can_change(u: &User, l: &Map<String, Value>) -> bool {
    u.role == "admin" || (pending(l) && can_review(Some(u))) || (wrote(u, l) && (u.role != "contributor" || pending(l)))
}
/// Delete: admins and publishers anything, contributors what they can edit.
pub fn can_delete(u: &User, l: &Map<String, Value>) -> bool {
    can_review(Some(u)) || can_change(u, l)
}
