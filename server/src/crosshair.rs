//! The practice crosshair: what everyone's screen shows while recording lineups for this server, so the
//! screenshots look the same. An admin sets it on the site's Settings page; the capture program gets it with
//! its ping and writes the CS2 commands itself. Only numbers and on/off, never commands: a server must not be
//! able to run anything in a player's game.
//!
//!   GET    /api/settings/crosshair   { crosshair, code, standard }   signed in
//!   PUT    /api/settings/crosshair   a crosshair, and the CS2 code it came from if any   admin
//!   DELETE /api/settings/crosshair   back to the standard one   admin
//!
//! Stored in <data>/server.json, next to the server's name.
use crate::{config::PATHS, http::{Req, Res}, js::{self, Fail, refuse}, users};
use serde_json::{Map, Value, json};
use std::sync::Mutex;

/// Also in tools/capture/cfg/nade_capture_look.cfg, for programs that haven't reached a server yet.
pub fn standard() -> Value {
    json!({
        "r": 255, "g": 166, "b": 26, "a": 255, "gap": 14, "length": 12, "thickness": 2, "dot": false, "outline": 1, "style": 4,
        "outlineR": 0, "outlineG": 0, "outlineB": 0, "outlineA": 255, "tShape": false, "recoil": false,
        "spreadLimit": 255, "splitDistance": 3, "splitInner": 100, "splitOuter": 30, "splitRatio": 0, "screenHeight": 1080,
    })
}

// What CS2 itself allows; src/crosshair-code.ts says what each one is. The capture program checks the same
// limits (Clean-Crosshair in nadebook.ps1).
const LIMITS: &[(&str, i64, i64)] = &[
    ("r", 0, 255), ("g", 0, 255), ("b", 0, 255), ("a", 0, 255), ("gap", -3840, 3840), ("length", 0, 255), ("thickness", 0, 32),
    ("outline", 0, 2), ("style", 0, 9), ("outlineR", 0, 255), ("outlineG", 0, 255), ("outlineB", 0, 255), ("outlineA", 0, 255),
    ("spreadLimit", 0, 255), ("splitDistance", 0, 127), ("splitInner", 0, 100), ("splitOuter", 30, 100), ("splitRatio", 0, 100),
    ("screenHeight", 240, 65535),
];
const FLAGS: &[&str] = &["dot", "tShape", "recoil"];
/// The styles that draw a cross.
const CROSSES: &[i64] = &[0, 2, 4, 5];

/// The crosshair with only known, checked values.
pub fn clean(v: &Value) -> Result<Value, Fail> {
    if !v.is_object() && !v.is_array() {
        return Err(refuse(400, "expected a crosshair"));
    }
    let mut out = Map::new();
    for (k, min, max) in LIMITS {
        let n = v.get(k).and_then(Value::as_i64).filter(|n| n >= min && n <= max);
        out.insert(k.to_string(), n.ok_or_else(|| refuse(400, format!("\"{k}\" must be a whole number from {min} to {max}")))?.into());
    }
    for k in FLAGS {
        let b = v.get(k).and_then(Value::as_bool);
        out.insert(k.to_string(), b.ok_or_else(|| refuse(400, format!("\"{k}\" must be on or off")))?.into());
    }
    let n = |k: &str| out[k].as_i64().unwrap_or(0);
    if n("a") == 0 || (CROSSES.contains(&n("style")) && n("length") == 0 && out["dot"] == false) {
        return Err(refuse(400, "That crosshair would be invisible."));
    }
    Ok(Value::Object(out))
}

/// <data>/server.json; {} when there is none.
pub fn read_conf() -> Result<Map<String, Value>, Fail> {
    if PATHS.server_conf.try_exists()? { js::read_object(&PATHS.server_conf) } else { Ok(Map::new()) }
}

static CONF: Mutex<()> = Mutex::new(());

pub fn change_conf(f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), Fail> {
    let _one_at_a_time = js::lock(&CONF);
    let mut conf = read_conf()?;
    f(&mut conf);
    std::fs::create_dir_all(&PATHS.data)?;
    Ok(js::write_json(&PATHS.server_conf, &Value::Object(conf))?)
}

/// This server's practice crosshair.
pub fn current() -> Value {
    let mut all = standard();
    if let Some(Value::Object(mine)) = read_conf().ok().and_then(|c| c.get("crosshair").cloned()) {
        all.as_object_mut().unwrap().extend(mine);
    }
    clean(&all).unwrap_or_else(|_| standard())
}

fn is_code(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.len() == 46 && s.starts_with("CS") && s[2..].bytes().all(|b| b.is_ascii_alphabetic() || (b'2'..=b'9').contains(&b)))
}

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    if req.path() != "/api/settings/crosshair" {
        return Ok(None);
    }
    let Some(user) = users::identify(req)? else { return Ok(Some(Res::error(401, "Sign in first."))) };
    let method = req.method.as_str();
    if method == "PUT" || method == "DELETE" {
        if user.role != "admin" {
            return Err(refuse(403, "Only an admin can do that."));
        }
        let (mut value, mut code) = (None, None);
        if method == "PUT" {
            req.need_json()?;
            let data = js::parse_sent(req.bytes()?)?;
            code = data.get("code").cloned();
            if code.as_ref().is_some_and(|c| !is_code(c)) {
                return Err(refuse(400, "Not a crosshair code."));
            }
            value = Some(clean(&data)?);
        }
        change_conf(|conf| {
            for (k, v) in [("crosshair", value), ("crosshairCode", code)] {
                match v {
                    Some(v) => { conf.insert(k.into(), v); }
                    None => { conf.shift_remove(k); }
                }
            }
        })?;
        js::log(format!("[settings] {} changed the practice crosshair", user.name));
    } else if method != "GET" {
        return Err(refuse(405, "not allowed"));
    }
    let code = read_conf()?.get("crosshairCode").cloned().unwrap_or(Value::Null);
    Ok(Some(Res::json(200, json!({ "crosshair": current(), "code": code, "standard": standard() }))))
}
