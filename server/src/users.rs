//! Users, roles and signing in.
//!
//! Roles:
//!   admin        everything, and managing users
//!   publisher    new lineups go live at once; reviews suggestions
//!   contributor  new lineups are suggestions until an admin or publisher approves them
//!
//! Names can change, so everything else points to a user's id (lineups: "authorId").
//!
//! Stored in <data>/users.json (readable only by the server's user):
//!   - passwords: scrypt with a random 16-byte salt per password ("scrypt:N:r:p:<salt>:<hash>"); never the password
//!   - app keys for the capture program, sign-up links and sessions: long random tokens, stored only as
//!     SHA-256 of a random 16-byte salt (kept next to it) plus the token
//!
//! Someone new gets an invitation: a role and a one-time sign-up link (valid 7 days), where they choose their
//! own name and password. The same kind of link resets a forgotten password. With NADEBOOK_STEAM=invited, a Steam account can take the
//! password's place, or be added to it (see steam.rs). Signing in sets an HttpOnly session cookie (30 days).
//!
//! API (JSON):
//!   POST   /api/auth/login              { name, password }      sign in
//!   POST   /api/auth/logout
//!   GET    /api/auth/me                 { user: { name, role, hasPassword, hasSteam, guideSeen } | null, steam }
//!   POST   /api/auth/guide-seen                                 don't show the getting-started banner again
//!   POST   /api/auth/invite/check       { token }               what this sign-up link is for: { name, reset }.
//!                                       An invitation has a name when one was suggested
//!   POST   /api/auth/invite             { token, name, password }   sign up, or choose a new password (signs in)
//!   POST   /api/auth/name               { name }                change your name (once in 30 days)
//!   POST   /api/auth/password           { current, password, deleteKeys }   change your password
//!   POST   /api/auth/steam              {} | { token } | { connect: true, password }   go to Steam: { url }.
//!                                       To sign in, to accept a sign-up link, or to add Steam to your account
//!   GET    /api/auth/steam/return                               back from Steam: sends the browser on
//!   DELETE /api/auth/steam                                      no longer sign in through Steam
//!   GET    /api/auth/keys                                       your app keys (never the keys themselves)
//!   POST   /api/auth/keys                                       a new app key: { id, key } (shown once)
//!   DELETE /api/auth/keys/<id>
//!   GET    /api/users                                           admin: { users, invites }
//!   PATCH  /api/users/<id>              { role, name }          admin: one or both
//!   POST   /api/users/<id>/link                                 admin: a new sign-up link (password reset)
//!   DELETE /api/users/<id>                                      admin
//!   POST   /api/invites                 { role, note }          admin: a new invitation: { id, token }
//!   POST   /api/invites/<id>/link                               admin: a new link for it
//!   DELETE /api/invites/<id>                                    admin
use crate::{config::{self, PATHS, Proxy}, http::{Req, Res}, js::{self, Fail, Slots, lock, refuse}, steam::{self, Want}};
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
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub password: Option<String>,
    /// SteamID, when they can sign in through Steam.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    steam: Option<String>,
    #[serde(default)]
    pub link: Option<Link>,
    #[serde(default)]
    pub keys: Vec<Key>,
    #[serde(default)]
    created: Option<String>,
    /// When they last got another name, unless that was right after they signed up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    renamed: Option<String>,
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
    /// Whose: an id.
    #[serde(default)]
    user: String,
    /// The same, before there were ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    expires: String,
}

/// For someone who isn't a user yet.
#[derive(Clone, Serialize, Deserialize)]
pub struct Invite {
    id: String,
    pub role: String,
    /// The name filled in on the sign-up page. They can change it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Who it is for, to the admins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    link: Option<Link>,
    #[serde(default)]
    created: Option<String>,
}
impl Invite {
    pub fn set_link(&mut self) -> String {
        let (link, token) = Link::new();
        self.link = Some(link);
        token
    }
    fn is_for(&self, name: &str) -> bool {
        self.name.as_ref().is_some_and(|n| same_name(n) == same_name(name))
    }
    pub fn label(&self) -> &str {
        self.note.as_deref().or(self.name.as_deref()).unwrap_or("someone")
    }
}
impl Link {
    fn new() -> (Link, String) {
        let token = new_token();
        (Link { token: Salted::new(&token), expires: in_days(LINK_DAYS) }, token)
    }
    pub fn works(&self) -> bool {
        in_future(&self.expires)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Store {
    #[serde(default)]
    pub users: Vec<User>,
    #[serde(default)]
    pub invites: Vec<Invite>,
    #[serde(default)]
    sessions: Vec<Session>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

impl User {
    fn new(name: String, role: &str) -> User {
        User { id: hex(&random::<8>()), name, role: role.into(), password: None, steam: None, link: None, keys: vec![], created: Some(js::now()), renamed: None, guide_seen: None, devices: vec![], other: Map::new() }
    }
    fn has_password(&self) -> bool {
        self.password.as_ref().is_some_and(|p| !p.is_empty())
    }
    /// Has accepted a sign-up link, with a password or Steam.
    pub fn can_sign_in(&self) -> bool {
        self.has_password() || self.steam.is_some()
    }
    fn public(&self) -> Value {
        json!({ "name": self.name, "role": self.role, "hasPassword": self.has_password(), "hasSteam": self.steam.is_some(), "guideSeen": js::truthy(self.guide_seen.as_ref()), "renameFrom": self.rename_from() })
    }
    /// When they can change their name again, or None when they can now. Admins always can.
    fn rename_from(&self) -> Option<String> {
        let next = js::date_ms(self.renamed.as_deref()?)? + RENAME_DAYS * DAY * 1000;
        (self.role != "admin" && next > js::now_ms()).then(|| js::date(next))
    }
    /// Someone who just signed up can still try names.
    fn is_new(&self) -> bool {
        self.created.as_deref().and_then(js::date_ms).is_some_and(|t| js::now_ms() - t < DAY * 1000)
    }
    fn knows_device(&self, device: &str) -> bool {
        self.devices.iter().any(|d| d.is(device))
    }
    /// A new one-time sign-up link for this user (replaces any earlier one). Returns the token.
    pub fn set_link(&mut self) -> String {
        let (link, token) = Link::new();
        self.link = Some(link);
        token
    }
}

impl Store {
    pub fn by_id(&self, id: &str) -> Option<&User> {
        self.users.iter().find(|u| u.id == id)
    }
    fn by_id_mut(&mut self, id: &str) -> Option<&mut User> {
        self.users.iter_mut().find(|u| u.id == id)
    }
    pub fn invite_for(&mut self, name: &str) -> Option<&mut Invite> {
        self.invites.iter_mut().find(|i| i.is_for(name))
    }
    pub fn remove_invite(&mut self, name: &str) -> bool {
        let before = self.invites.len();
        self.invites.retain(|i| !i.is_for(name));
        self.invites.len() < before
    }
    /// Brings a store from before there were ids and invitations up to date. The same every time, until it is saved.
    fn migrate(&mut self) {
        for u in self.users.iter_mut().filter(|u| u.id.is_empty()) {
            u.id = sha256(&format!("user:{}:{}", u.name, u.created.as_deref().unwrap_or("")))[..16].into();
        }
        for x in &mut self.sessions {
            if let Some(name) = x.name.take() {
                x.user = self.users.iter().find(|u| u.name == name).map(|u| u.id.clone()).unwrap_or_default();
            }
        }
        let (users, new): (Vec<_>, Vec<_>) = self.users.drain(..).partition(|u| u.can_sign_in() || !u.keys.is_empty());
        self.users = users;
        self.invites.extend(new.into_iter().map(|u| Invite { id: u.id, role: u.role, name: Some(u.name), note: None, link: u.link, created: u.created }));
    }
    pub fn find(&self, name: &str) -> Option<&User> {
        let n = same_name(name);
        self.users.iter().find(|u| same_name(&u.name) == n)
    }
    pub fn find_mut(&mut self, name: &str) -> Option<&mut User> {
        let n = same_name(name);
        self.users.iter_mut().find(|u| same_name(&u.name) == n)
    }
    pub fn is_last_admin(&self, id: &str) -> bool {
        let mut admins = self.users.iter().filter(|u| u.role == "admin");
        admins.next().is_some_and(|u| u.id == id) && admins.next().is_none()
    }
}

// ---------- tokens and passwords ----------

pub fn random<const N: usize>() -> [u8; N] {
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
/// People should be able to tell who made a lineup, so names don't change all the time.
const RENAME_DAYS: i64 = 30;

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
    let mut s = serde_json::from_slice::<Store>(&fs::read(&PATHS.users)?)?;
    s.migrate();
    let s = Arc::new(s);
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
    sessions.retain(|x| in_future(&x.expires) && users.iter().any(|u| u.id == x.user));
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

const TAKEN: &str = "Someone here already has that name.";
fn good_name(name: &str) -> Result<String, Fail> {
    valid_name(name).ok_or_else(|| refuse(400, "A name is 1 to 32 letters, digits, spaces, dots, dashes or underscores."))
}

/// A new invitation: (its id, the link's token).
pub fn invite(role: &str, name: Option<&str>, note: &str) -> Result<(String, String), Fail> {
    let name = name.map(good_name).transpose()?;
    if !ROLES.contains(&role) {
        return Err(refuse(400, format!("The role must be one of: {}.", ROLES.join(", "))));
    }
    let note = Some(js::cut(js::trim(note), 60)).filter(|n| !n.is_empty());
    update(|s| {
        if let Some(n) = name.as_ref().filter(|n| s.find(n).is_some() || s.invites.iter().any(|i| i.is_for(n))) {
            return Err(refuse(400, format!("There is already a user or an invitation called \"{n}\".")));
        }
        let mut i = Invite { id: hex(&random::<8>()), role: role.into(), name, note, link: None, created: Some(js::now()) };
        let token = i.set_link();
        let id = i.id.clone();
        s.invites.push(i);
        Ok((id, token))
    })
}

/// How someone will sign in from now on.
enum Way {
    /// With the name they chose, if they did.
    Password(String, Option<String>),
    /// With their name there, if we know it.
    Steam(String, Option<String>),
}

const EXPIRED: &str = "This link has expired or was already used. Ask an admin for a new one.";

/// Someone accepts a sign-up link: a new user from an invitation, or an old one starting over. The user, and
/// whether they are new.
fn accept(is_link: impl Fn(&Link) -> bool, way: Way) -> Result<(User, bool), Fail> {
    let fits = |l: &Option<Link>| l.as_ref().is_some_and(|l| l.works() && is_link(l));
    update(|now| {
        if let Way::Steam(id, _) = &way {
            // One Steam account is one user. (Starting over with the same one is fine.)
            if now.users.iter().any(|u| u.steam.as_ref() == Some(id) && !fits(&u.link)) {
                return Err(refuse(409, "That Steam account belongs to another user here."));
            }
        }
        // For a reset, this is now the only way in: whoever got in before must not get in any other way.
        if let Some(u) = now.users.iter_mut().find(|u| fits(&u.link)) {
            u.keys.clear();
            u.devices.clear();
            u.link = None;
            (u.password, u.steam) = match way { Way::Password(p, _) => (Some(p), None), Way::Steam(id, _) => (None, Some(id)) };
            let u = u.clone();
            now.sessions.retain(|x| x.user != u.id);
            return Ok((u, false));
        }
        let at = now.invites.iter().position(|i| fits(&i.link)).ok_or_else(|| refuse(404, EXPIRED))?; // still there: a link works once
        let i = now.invites.remove(at);
        let u = match way {
            Way::Password(p, name) => {
                let name = good_name(name.or(i.name).as_deref().unwrap_or(""))?;
                if now.find(&name).is_some() {
                    return Err(refuse(400, TAKEN));
                }
                User { password: Some(p), ..User::new(name, &i.role) }
            }
            // They can change it right after.
            Way::Steam(id, name) => User { steam: Some(id), ..User::new(free_name(now, &i.name.or(name).unwrap_or_default()), &i.role) },
        };
        now.users.push(u.clone());
        Ok((u, true))
    })
}

/// A name nobody has yet, close to this one. Steam names can be anything.
fn free_name(s: &Store, like: &str) -> String {
    let kept: String = like.nfc().map(|c| if valid_name(&format!("x{c}x")).is_some() { c } else { ' ' }).collect();
    let short: String = kept.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(28).collect();
    let base = valid_name(&short).unwrap_or_else(|| "Player".into());
    (1..).map(|n| if n == 1 { base.clone() } else { format!("{base} {n}") }).find(|n| s.find(n).is_none()).expect("some number is free")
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
    Ok(session.and_then(|x| s.by_id(&x.user)).cloned())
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
            let (user, id) = (u.id.clone(), k.id.clone());
            std::thread::spawn(move || {
                let saved = update(|now| {
                    if let Some(mine) = now.by_id_mut(&user).and_then(|u| u.keys.iter_mut().find(|k| k.id == id)) {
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
fn start_session(req: &Req, user: &str) -> Result<[String; 2], Fail> {
    let token = new_token();
    let device = update(|s| {
        let device = req.cookie(DEVICE_COOKIE).filter(|d| s.users.iter().any(|u| u.knows_device(d))).unwrap_or_else(new_token);
        let u = s.by_id_mut(user).ok_or_else(|| refuse(401, "Sign in first."))?;
        if !u.knows_device(&device) {
            u.devices.push(Salted::new(&device));
            let extra = u.devices.len().saturating_sub(20);
            u.devices.drain(..extra);
        }
        s.sessions.push(Session { token: Salted::new(&token), user: user.into(), name: None, expires: in_days(SESSION_DAYS) });
        // The oldest make way.
        let mut extra = s.sessions.iter().filter(|x| x.user == user).count().saturating_sub(MAX_SESSIONS);
        s.sessions.retain(|x| x.user != user || extra == 0 || { extra -= 1; false });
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
    if !p.starts_with("/api/auth/") && !["/api/users", "/api/invites"].iter().any(|a| p.strip_prefix(a).is_some_and(|r| r.is_empty() || r.starts_with('/'))) {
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
                Some(u) => vec![format!("device:{}", u.id)],
                None => vec![format!("ip:{ip}"), format!("name:{n}@{ip}"), format!("anyip:{n}")],
            })?;
            // Without such a user, check something anyway: the time it takes must not tell who exists.
            let stored = u.filter(|u| u.has_password()).and_then(|u| u.password.as_deref());
            let right = check_password(&js::text(data.get("password")), stored.unwrap_or_else(|| nobody()));
            let Some(u) = u.filter(|_| right && stored.is_some()) else { return Err(wrong(401, "Wrong name or password.")) };
            tried.undo();
            let [a, b] = start_session(req, &u.id)?;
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
        ("GET", "/api/auth/me") => return Ok(Res::json(200, json!({ "user": me.map(|u| u.public()), "steam": config::steam() }))),

        // --- sign-up links ---
        ("POST", "/api/auth/invite" | "/api/auth/invite/check") => {
            let tried = attempt(vec![format!("link:{}", client_ip(req))])?;
            let data = req.json()?; // the token is never in an address: those end up in logs
            let token = js::text(data.get("token"));
            let is_link = |l: &Link| l.token.is(&token);
            let Some((name, reset)) = linked(&s, is_link) else { return Err(wrong(404, EXPIRED)) };
            tried.undo();
            if p.ends_with("/check") {
                return Ok(Res::json(200, json!({ "name": name, "reset": reset })));
            }
            let password = hash_password(good_password(data.get("password"))?);
            let chosen = data.get("name").filter(|_| !reset).map(|n| js::text(Some(n)));
            let (user, new) = accept(is_link, Way::Password(password, chosen))?;
            let [a, b] = start_session(req, &user.id)?;
            log(format!("[users] {} {}", user.name, if new { "signed up" } else { "set a password" }));
            return Ok(Res::json(200, json!({ "user": user.public() })).with("set-cookie", a).with("set-cookie", b));
        }

        // --- Steam ---
        ("POST" | "GET" | "DELETE", "/api/auth/steam" | "/api/auth/steam/return") if !config::steam() => return Err(refuse(404, "Signing in through Steam is off.")),
        ("POST", "/api/auth/steam") => {
            let data = req.json()?;
            let want = if let Some(token) = data.get("token") {
                let tried = attempt(vec![format!("link:{}", client_ip(req))])?;
                let token = js::text(Some(token));
                let links = s.users.iter().filter_map(|u| u.link.as_ref()).chain(s.invites.iter().filter_map(|i| i.link.as_ref()));
                let Some(l) = links.into_iter().find(|l| l.works() && l.token.is(&token)) else { return Err(wrong(404, EXPIRED)) };
                tried.undo();
                Want::Invite { link: l.token.hash.clone() }
            } else if js::truthy(data.get("connect")) {
                let me = me.ok_or_else(|| refuse(401, "Sign in first."))?;
                // A new way in, so it takes more than a browser someone left open.
                let tried = attempt(vec![format!("password:{}", me.id)])?;
                if !check_password(&js::text(data.get("password")), me.password.as_deref().unwrap_or("")) {
                    return Err(wrong(400, "Your current password is wrong."));
                }
                tried.undo();
                Want::Connect { user: me.id }
            } else {
                Want::Login
            };
            let (url, cookie) = steam::start(req, want)?;
            return Ok(Res::json(200, json!({ "url": url })).with("set-cookie", cookie));
        }
        ("GET", "/api/auth/steam/return") => return back_from_steam(req, me),
        _ => {}
    }

    let Some(me) = me else { return Err(refuse(401, "Sign in first.")) };

    // --- your own account ---
    match (m, p) {
        ("POST", "/api/auth/password") => {
            let data = req.json()?;
            let tried = attempt(vec![format!("password:{}", me.id)])?;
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
                now.sessions.retain(|x| x.user != me.id || token.as_ref().is_some_and(|t| x.token.is(t)));
                Ok(())
            })?;
            return ok();
        }
        ("DELETE", "/api/auth/steam") => {
            update(|now| {
                let mine = mine(now, &me)?;
                if !mine.has_password() {
                    return Err(refuse(400, "Steam is your only way to sign in."));
                }
                mine.steam = None;
                Ok(())
            })?;
            log(format!("[users] {} disconnected Steam", me.name));
            return ok();
        }
        ("POST", "/api/auth/name") => {
            attempt(vec![format!("rename:{}", me.id)])?;
            let name = good_name(&js::text(req.json()?.get("name")))?;
            let user = update(|now| {
                if now.find(&name).is_some_and(|u| u.id != me.id) {
                    return Err(refuse(400, TAKEN));
                }
                let mine = mine(now, &me)?;
                if same_name(&mine.name) != same_name(&name) { // only upper and lower case: always fine
                    if let Some(date) = mine.rename_from() {
                        return Err(refuse(400, format!("You can change your name again on {}.", &date[..10])));
                    }
                    if !mine.is_new() {
                        mine.renamed = Some(js::now());
                    }
                }
                mine.name = name.clone();
                Ok(mine.clone())
            })?;
            if user.name != me.name {
                log(format!("[users] {} is now called {}", me.name, user.name));
                crate::lineups::bump(); // they show the name
            }
            return Ok(Res::json(200, json!({ "user": user.public() })));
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

    // --- managing users and invitations (admin) ---
    if me.role != "admin" && (p.starts_with("/api/users") || p.starts_with("/api/invites")) {
        return Err(refuse(403, "Only an admin can do that."));
    }
    let no_such = || refuse(404, "No such user.");
    let gone = || refuse(404, "That invitation is gone. They may have signed up.");
    match (m, &p.split('/').skip(2).collect::<Vec<_>>()[..]) {
        ("GET", ["users"]) => {
            let users: Vec<_> = s.users.iter().map(|u| json!({
                "id": u.id, "name": u.name, "role": u.role, "hasPassword": u.has_password(), "steam": u.steam, "created": u.created,
                "linkPending": u.link.as_ref().is_some_and(Link::works), "keys": u.keys.len(),
            })).collect();
            let invites: Vec<_> = s.invites.iter().map(|i| json!({
                "id": i.id, "role": i.role, "name": i.name, "note": i.note, "created": i.created,
                "expires": i.link.as_ref().filter(|l| l.works()).map(|l| &l.expires),
            })).collect();
            Ok(Res::json(200, json!({ "users": users, "invites": invites })))
        }
        ("PATCH", ["users", id]) => {
            let data = req.json()?;
            let role = data.get("role").map(|r| js::text(Some(r)));
            if role.as_ref().is_some_and(|r| !ROLES.contains(&r.as_str())) {
                return Err(refuse(400, "Unknown role."));
            }
            let name = data.get("name").map(|n| good_name(&js::text(Some(n)))).transpose()?;
            let (old, new) = update(|now| {
                if role.as_ref().is_some_and(|r| r != "admin") && now.is_last_admin(id) {
                    return Err(refuse(400, "There has to be at least one admin."));
                }
                if name.as_ref().and_then(|n| now.find(n)).is_some_and(|u| u.id != *id) {
                    return Err(refuse(400, TAKEN));
                }
                let u = now.by_id_mut(id).ok_or_else(no_such)?;
                let old = u.name.clone();
                if let Some(r) = &role {
                    u.role = r.clone();
                }
                if let Some(n) = name.as_ref().filter(|n| **n != old) {
                    u.name = n.clone();
                    u.renamed = Some(js::now()); // so they can't just change it back
                }
                Ok((old, u.name.clone()))
            })?;
            if let Some(r) = &role {
                log(format!("[users] {} made {old} {r}", me.name));
            }
            if old != new {
                log(format!("[users] {} renamed {old} to {new}", me.name));
                crate::lineups::bump(); // they show the name
            }
            ok()
        }
        ("POST", ["users", id, "link"]) => {
            let (name, token) = update(|now| {
                let u = now.by_id_mut(id).ok_or_else(no_such)?;
                Ok((u.name.clone(), u.set_link()))
            })?;
            Ok(Res::json(200, json!({ "name": name, "token": token })))
        }
        ("DELETE", ["users", id]) => {
            let gone = update(|now| {
                let u = now.by_id(id).ok_or_else(no_such)?.clone();
                if u.id == me.id {
                    return Err(refuse(400, "You cannot remove yourself."));
                }
                if now.is_last_admin(id) {
                    return Err(refuse(400, "There has to be at least one admin."));
                }
                now.users.retain(|x| x.id != u.id);
                Ok(u)
            })?;
            crate::lineups::keep_name(&gone)?;
            log(format!("[users] {} removed {}", me.name, gone.name));
            ok()
        }
        ("POST", ["invites"]) => {
            let data = req.json()?;
            let (role, note) = (js::text(data.get("role")), js::text(data.get("note")));
            let (id, token) = invite(&role, None, &note)?;
            log(format!("[users] {} made an invitation ({role})", me.name));
            Ok(Res::json(200, json!({ "id": id, "token": token })))
        }
        ("POST", ["invites", id, "link"]) => {
            let token = update(|now| Ok(now.invites.iter_mut().find(|i| i.id == *id).ok_or_else(gone)?.set_link()))?;
            Ok(Res::json(200, json!({ "id": id, "token": token })))
        }
        ("DELETE", ["invites", id]) => {
            update(|now| {
                let at = now.invites.iter().position(|i| i.id == *id).ok_or_else(gone)?;
                now.invites.remove(at);
                Ok(())
            })?;
            ok()
        }
        _ => Err(refuse(404, "not found")),
    }
}

/// What a sign-up link that works is for: (the name, if there is one; whether it's an existing user's).
fn linked(s: &Store, is_link: impl Fn(&Link) -> bool) -> Option<(Option<String>, bool)> {
    let fits = |l: &Option<Link>| l.as_ref().is_some_and(|l| l.works() && is_link(l));
    let user = s.users.iter().find(|u| fits(&u.link)).map(|u| (Some(u.name.clone()), true));
    user.or_else(|| s.invites.iter().find(|i| fits(&i.link)).map(|i| (i.name.clone(), false)))
}

/// Back from Steam. This is the browser itself opening an address, so it is sent on to a page of the site,
/// which says what went wrong if something did ("#/signin/steam-<what>").
fn back_from_steam(req: &Req, me: Option<User>) -> Result<Res, Fail> {
    let to = |page: &str| Res { status: 303, ..Default::default() }.with("location", format!("/#/{page}")).with("cache-control", "no-store".into()).with("set-cookie", steam::clear_cookie(req));
    let tried = attempt(vec![format!("steam:{}", client_ip(req))]);
    let Ok(tried) = tried else { return Ok(to("signin/steam-busy")) };
    let Some((want, id)) = steam::finish(req) else { return Ok(to("signin/steam-failed")) };
    let page = if matches!(want, Want::Connect { .. }) { "account" } else { "signin" };
    let id = match id {
        Ok(id) => id,
        Err("cancelled") => { tried.undo(); return Ok(to(page)) }
        Err(why) => {
            js::log(format!("[users] a sign-in through Steam was refused: {why}"));
            return Ok(to(&format!("{page}/steam-failed")));
        }
    };
    tried.undo();
    match want {
        Want::Login => {
            let s = load()?;
            let Some(u) = s.users.iter().find(|u| u.steam.as_ref() == Some(&id)) else { return Ok(to("signin/steam-unknown")) };
            let [a, b] = start_session(req, &u.id)?;
            js::log(format!("[users] {} signed in through Steam", u.name));
            Ok(to("").with("set-cookie", a).with("set-cookie", b))
        }
        Want::Invite { link } => {
            let is_link = |l: &Link| l.token.hash == link;
            let s = load()?;
            let Some((suggested, _)) = linked(&s, is_link) else { return Ok(to("signin/steam-link")) };
            let name = if suggested.is_some() { None } else { steam::name(&id) };
            let (user, new) = match accept(is_link, Way::Steam(id.clone(), name)) {
                Ok(done) => done,
                Err(e) if e.status == Some(404) => return Ok(to("signin/steam-link")),
                Err(e) if e.status == Some(409) => return Ok(to("signin/steam-taken")),
                Err(e) => return Err(e),
            };
            let [a, b] = start_session(req, &user.id)?;
            js::log(format!("[users] {} {} with Steam", user.name, if new { "signed up" } else { "starts over" }));
            Ok(to(if new { "welcome" } else { "account" }).with("set-cookie", a).with("set-cookie", b))
        }
        Want::Connect { user } => {
            // Still the same person in this browser.
            let Some(me) = me.filter(|m| m.id == user) else { return Ok(to("signin/steam-failed")) };
            let free = update(|now| {
                if now.users.iter().any(|u| u.steam.as_ref() == Some(&id) && u.id != me.id) {
                    return Ok(false);
                }
                mine(now, &me)?.steam = Some(id.clone());
                Ok(true)
            })?;
            if !free {
                return Ok(to("account/steam-taken"));
            }
            js::log(format!("[users] {} connected Steam", me.name));
            Ok(to("account"))
        }
    }
}

fn mine<'a>(now: &'a mut Store, me: &User) -> Result<&'a mut User, Fail> {
    now.by_id_mut(&me.id).ok_or_else(|| refuse(401, "Sign in first."))
}

// ---------- what a user may do with a lineup ----------

pub fn can_review(u: Option<&User>) -> bool {
    u.is_some_and(|u| u.role == "admin" || u.role == "publisher")
}
fn pending(l: &Map<String, Value>) -> bool {
    l.get("status").is_some_and(|s| s == "pending")
}
/// Whether it's this user's lineup.
pub fn wrote(u: &User, l: &Map<String, Value>) -> bool {
    l.get("authorId").is_some_and(|a| *a == u.id)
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
