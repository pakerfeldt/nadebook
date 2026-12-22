//! Signing in through Steam (NADEBOOK_STEAM, see config.rs). Steam speaks OpenID 2.0: the visitor goes to
//! Steam's own page, and comes back with an answer that Steam itself has to confirm. All we get is their
//! SteamID, a number, and the name on their public profile. What it gives access to is decided in users.rs.
//!
//! What someone was doing is kept in a cookie, signed with a key only this process has. The answer only counts
//! in the browser that asked, within 10 minutes, once: its return address, which Steam signs, has the same
//! random number as the cookie.
use crate::{config, http::Req, js::{self, Fail, Slots, lock, refuse}};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{collections::HashMap, io::Read, sync::{LazyLock, Mutex}, time::{Duration, Instant}};

const STEAM: &str = "https://steamcommunity.com/openid/login";
const NS: &str = "http://specs.openid.net/auth/2.0";
const ANYONE: &str = "http://specs.openid.net/auth/2.0/identifier_select";
const MINUTES: u64 = 10;

/// What the visitor wants with their Steam account.
#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Want {
    Login,
    /// Accept a sign-up link: its stored hash.
    Invite { link: String },
    /// Add Steam to the account they are signed in to: the user's id.
    Connect { user: String },
}

#[derive(Serialize, Deserialize)]
struct Trip {
    want: Want,
    /// The random number in the return address.
    id: String,
    /// When it stops counting, in ms.
    until: i64,
}

/// Steam's sign-in page. Tests use their own, which can only be on this computer.
fn endpoint() -> String {
    config::var("NADEBOOK_STEAM_TEST").filter(|u| u.starts_with("http://127.0.0.1:")).unwrap_or_else(|| STEAM.into())
}

fn cookie_name(req: &Req) -> &'static str {
    if req.https() { "__Host-nb_steam" } else { "nb_steam" }
}
fn set_cookie(req: &Req, value: &str, age: u64) -> String {
    format!("{}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={age}{}", cookie_name(req), if req.https() { "; Secure" } else { "" })
}
pub fn clear_cookie(req: &Req) -> String {
    set_cookie(req, "", 0)
}

fn mac(text: &str) -> Hmac<Sha256> {
    static KEY: LazyLock<[u8; 32]> = LazyLock::new(crate::users::random);
    let mut m = Hmac::<Sha256>::new_from_slice(&*KEY).expect("any length will do");
    m.update(text.as_bytes());
    m
}

fn return_to(site: &str, id: &str) -> String {
    format!("{site}/api/auth/steam/return?trip={id}")
}

/// Sends someone to Steam: (the address, the cookie to set).
pub fn start(req: &Req, want: Want) -> Result<(String, String), Fail> {
    let site = config::public_url().ok_or_else(|| refuse(404, "Signing in through Steam is off."))?;
    let id = BASE64_URL_SAFE_NO_PAD.encode(crate::users::random::<24>());
    let trip = Trip { want, id: id.clone(), until: js::now_ms() + MINUTES as i64 * 60_000 };
    let text = BASE64_URL_SAFE_NO_PAD.encode(serde_json::to_string(&trip)?);
    let sign = BASE64_URL_SAFE_NO_PAD.encode(mac(&text).finalize().into_bytes());
    let mut url = url::Url::parse(&endpoint()).map_err(|_| refuse(500, "bad address"))?;
    url.query_pairs_mut().extend_pairs([
        ("openid.ns", NS), ("openid.mode", "checkid_setup"), ("openid.identity", ANYONE), ("openid.claimed_id", ANYONE),
        ("openid.return_to", &return_to(&site, &id)), ("openid.realm", &site),
    ]);
    Ok((url.into(), set_cookie(req, &format!("{text}.{sign}"), MINUTES * 60)))
}

/// Trips that ended with a sign-in: they don't count again.
static USED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
/// Questions to Steam at the same time.
static ASKING: Slots = Slots::new(8);

/// What the visitor was doing, from the cookie.
fn trip(req: &Req) -> Option<Trip> {
    let cookie = req.cookie(cookie_name(req))?;
    let (text, sign) = cookie.split_once('.')?;
    mac(text).verify_slice(&BASE64_URL_SAFE_NO_PAD.decode(sign).ok()?).ok()?;
    let t: Trip = serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(text).ok()?).ok()?;
    (t.until > js::now_ms() && !lock(&USED).contains_key(&t.id)).then_some(t)
}

/// Someone came back from Steam: what they wanted, and their SteamID when Steam confirms it. None: there is
/// no such trip in this browser.
pub fn finish(req: &Req) -> Option<(Want, Result<String, &'static str>)> {
    let t = trip(req)?;
    let id = check(req, &t.id);
    if id.is_ok() {
        let mut used = lock(&USED);
        used.retain(|_, at| at.elapsed() < Duration::from_secs(MINUTES * 60));
        if used.insert(t.id, Instant::now()).is_some() {
            return None; // the same one twice, at the same time
        }
    }
    Some((t.want, id))
}

fn check(req: &Req, trip: &str) -> Result<String, &'static str> {
    let mut got: HashMap<String, String> = HashMap::new();
    for (k, v) in req.url.query_pairs() {
        // Twice the same: we could check one and Steam the other.
        if got.insert(k.into_owned(), v.into_owned()).is_some() {
            return Err("a value came twice");
        }
    }
    let get = |k: &str| got.get(k).map(String::as_str).unwrap_or("");
    if get("openid.mode") == "cancel" {
        return Err("cancelled");
    }
    let site = config::public_url().unwrap_or_default();
    if get("trip") != trip || get("openid.return_to") != return_to(&site, trip) {
        return Err("it is for something else");
    }
    if get("openid.ns") != NS || get("openid.mode") != "id_res" || get("openid.op_endpoint") != endpoint() {
        return Err("it is not a sign-in from Steam");
    }
    // Steam only vouches for what it lists as signed.
    let signed: Vec<_> = get("openid.signed").split(',').collect();
    if !["op_endpoint", "claimed_id", "identity", "return_to", "response_nonce"].iter().all(|k| signed.contains(k)) {
        return Err("not everything is signed");
    }
    let id = get("openid.claimed_id").strip_prefix("https://steamcommunity.com/openid/id/").unwrap_or("");
    if get("openid.identity") != get("openid.claimed_id") || id.len() != 17 || !id.starts_with("7656119") || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("it has no SteamID");
    }
    let mut ask = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in got.iter().filter(|(k, _)| k.starts_with("openid.") && *k != "openid.mode") {
        ask.append_pair(k, v);
    }
    ask.append_pair("openid.mode", "check_authentication");
    let answer = ASKING.run(|| ask_steam(&ask.finish())).map_err(|e| {
        js::log(format!("[steam] no answer: {e}"));
        "Steam does not answer"
    })?;
    if answer.lines().any(|l| l == "is_valid:true") { Ok(id.into()) } else { Err("Steam does not confirm it") }
}

fn agent(redirects: u32) -> ureq::Agent {
    // Deprecated for lacking post-quantum encryption: nothing secret is sent, only what the browser brought along.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default(); // fails when it's there already
    ureq::Agent::config_builder()
        .https_only(endpoint() == STEAM).max_redirects(redirects).timeout_global(Some(Duration::from_secs(10))).user_agent("Nadebook").build().into()
}

fn ask_steam(form: &str) -> Result<String, ureq::Error> {
    let mut res = agent(0).post(&endpoint()).content_type("application/x-www-form-urlencoded").send(form)?;
    res.body_mut().with_config().limit(4096).read_to_string()
}

/// The name on someone's public Steam profile. Only a suggestion, so it may fail.
pub fn name(id: &str) -> Option<String> {
    let url = format!("{}/profiles/{id}?xml=1", endpoint().trim_end_matches("/openid/login"));
    let mut start = Vec::new(); // it comes first; the rest can be long
    let read = agent(3).get(&url).call().map(|r| r.into_body().into_reader().take(4096).read_to_end(&mut start));
    if !matches!(read, Ok(Ok(_))) {
        js::log("[steam] could not look up a name");
    }
    let page = String::from_utf8_lossy(&start);
    Some(page.split_once("<steamID><![CDATA[")?.1.split_once("]]>")?.0.to_string())
}
