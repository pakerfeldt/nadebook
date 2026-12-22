//! Lineups API: the site loads lineups from here at runtime (nothing is baked into the page), and checks a
//! revision number to pick up new, changed or deleted lineups without reloading.
//!
//!   GET    /api/lineups               { rev, name, access, lineups: [...], executes: [...] }  every lineup, with
//!                                     image URLs, and the executes made of them (executes.rs)
//!   GET    /api/lineups/rev           { rev, name, access }                  cheap check for changes
//! On a protected server (NADEBOOK_ACCESS) these and the images need a signed-in user: otherwise 401 with
//! { error, name, access }, so the site can still show its title on the sign-in page. name is this server's own
//! name (NADEBOOK_NAME, or `nadebook name`), or null.
//!   GET    /lineup-images/<map>/<id>/<file>                    a lineup's screenshot or clip
//!   PATCH  /api/lineup/<map>/<id>     edit title, throw style, mouse button, side, type or notes, or
//!                                     remove its clip
//!   DELETE /api/lineup/<map>/<id>     move a lineup to the trash folder
//!   POST   /api/lineup/<map>/<id>/approve   { version } publish a suggestion (admin or publisher), when it is
//!                                     still what the reviewer saw: version as in the list. Otherwise 409.
//!   POST   /api/lineup/<map>/<id>/reject    move a suggestion to the trash (admin or publisher)
//!
//! Suggestions (status "pending") are only listed for their author and for reviewers. Who may edit or delete
//! what: can_change and can_delete in users.rs. Signed in with the site's session cookie.
use crate::{
    clip, config::{self, PATHS}, crosshair, executes, http::{Content, Req, Res}, js::{self, Fail, lock, refuse},
    users::{self, User, can_change, can_delete, can_review, can_see, sha256, wrote}, validate::{CLICKS, NADE_TYPES, SIDES, THROW_KINDS, one_of},
};
use serde_json::{Map, Value, json};
use std::{fs, path::{Path, PathBuf}, sync::{LazyLock, Mutex, atomic::{AtomicI64, Ordering}}, time::UNIX_EPOCH};

/// Changes whenever a lineup is added, edited or deleted through this server.
static REV: LazyLock<AtomicI64> = LazyLock::new(|| AtomicI64::new(js::now_ms()));
pub fn bump() {
    REV.fetch_add(1, Ordering::Relaxed);
}
/// Held while a lineup is changed, so two changes at once can't undo each other.
pub static CHANGING: Mutex<()> = Mutex::new(());

pub fn dir(map: &str, id: &str) -> PathBuf {
    PATHS.lineups.join(map).join(id)
}
pub fn save(file: &Path, l: Map<String, Value>) -> Result<(), Fail> {
    Ok(js::write_json(file, &Value::Object(l))?)
}
/// Deleted lineups can be put back by hand for this long.
const TRASH_DAYS: i64 = 30;
/// Uploads stop while there is less free space than this, so that signing in, for one, keeps working.
const FREE_BYTES: u64 = 500 << 20;

pub fn trash(map: &str, id: &str) -> Result<(), Fail> {
    fs::create_dir_all(&PATHS.trash)?;
    fs::rename(dir(map, id), PATHS.trash.join(format!("{map}-{id}-{}", js::now_ms())))?;
    bump();
    Ok(())
}

/// NADEBOOK_NAME wins; otherwise the stored one, read every time (a tiny file) so `nadebook name` needs no restart.
fn server_name() -> Option<String> {
    config::env_name().or_else(|| Some(js::trim(&js::text(crosshair::read_conf().ok()?.get("name"))).to_string()).filter(|n| !n.is_empty()))
}

/// Moves a lineup's clip to the trash, if it has one, with a copy of the lineup to tell whose it was.
fn trash_clip(map: &str, id: &str) -> Result<(), Fail> {
    let file = dir(map, id).join(clip::FILE);
    if file.is_file() {
        let to = PATHS.trash.join(format!("{map}-{id}-{}-clip", js::now_ms()));
        fs::create_dir_all(&to)?;
        fs::copy(dir(map, id).join("lineup.json"), to.join("lineup.json"))?;
        fs::rename(file, to.join(clip::FILE))?;
    }
    Ok(())
}

/// Removes what has been in the trash for long enough. The time is in the name: <map>-<id>-<ms>, sometimes
/// with something after it. Anything else in there is left alone.
pub fn empty_trash() {
    let old = js::now_ms() - TRASH_DAYS * 86_400_000;
    for name in list(&PATHS.trash) {
        let when = name.split(['-', '.']).filter(|p| p.len() == 13).filter_map(|p| p.parse::<i64>().ok()).next_back();
        if when.is_some_and(|t| t < old) {
            let path = PATHS.trash.join(&name);
            let gone = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            js::log(match gone {
                Ok(()) => format!("[lineups] {name} was in the trash for {TRASH_DAYS} days: removed"),
                Err(e) => format!("[lineups] cannot remove {name} from the trash: {e}"),
            });
        }
    }
}

pub fn disk_space() -> Result<(), Fail> {
    match rustix::fs::statvfs(&PATHS.lineups) {
        Ok(s) if s.f_bavail.saturating_mul(s.f_frsize) < FREE_BYTES => {
            js::log("[capture] upload refused: less than 500 MB of disk space left");
            Err(refuse(503, "the server's disk is almost full"))
        }
        _ => Ok(()),
    }
}

/// The folders of all lineups.
fn folders() -> Vec<PathBuf> {
    list(&PATHS.lineups).iter().flat_map(|map| list(&PATHS.lineups.join(map)).into_iter().map(move |id| dir(map, &id))).collect()
}

/// A user's lineups that nobody has approved, and those of theirs in the trash: how many wait, and bytes for all.
pub fn unreviewed(user: &User) -> (usize, u64) {
    let (mut count, mut bytes) = (0, 0);
    let trashed: Vec<_> = list(&PATHS.trash).iter().map(|n| PATHS.trash.join(n)).collect();
    for (dir, in_trash) in folders().into_iter().map(|d| (d, false)).chain(trashed.into_iter().map(|d| (d, true))) {
        let Ok(l) = js::read_object(&dir.join("lineup.json")) else { continue };
        if wrote(user, &l) && (in_trash || l.get("status").is_some_and(|s| s == "pending")) {
            count += !in_trash as usize;
            bytes += list(&dir).iter().filter_map(|f| fs::metadata(dir.join(f)).ok()).map(|m| m.len()).sum::<u64>();
        }
    }
    (count, bytes)
}

/// Lineups from before users had ids: says whose they are, once. ("": nobody's who is still here.)
pub fn migrate() -> Result<(), Fail> {
    let s = users::load()?;
    let trashed = list(&PATHS.trash).into_iter().map(|n| PATHS.trash.join(n));
    for dir in folders().into_iter().chain(trashed) {
        let file = dir.join("lineup.json");
        let Ok(mut l) = js::read_object(&file) else { continue };
        if l.contains_key("authorId") {
            continue;
        }
        let gone = js::truthy(l.get("authorGone")); // someone else has that name now
        let author = s.users.iter().find(|u| !gone && l.get("author").is_some_and(|a| *a == u.name));
        l.insert("authorId".into(), json!(author.map_or("", |u| &u.id)));
        l.shift_remove("authorGone");
        save(&file, l)?;
    }
    Ok(())
}

/// For a removed user: their lineups keep the name they had last.
pub fn keep_name(user: &User) -> Result<(), Fail> {
    let _one_at_a_time = lock(&CHANGING);
    for dir in folders() {
        let file = dir.join("lineup.json");
        let Ok(mut l) = js::read_object(&file) else { continue };
        if wrote(user, &l) && l.get("author").is_none_or(|a| *a != user.name) {
            l.insert("author".into(), json!(user.name));
            save(&file, l)?;
        }
    }
    Ok(())
}

/// The kind of picture ("aim"), or "clip", and its content type, for the file names we use.
fn image(file: &str) -> Option<(&str, &'static str)> {
    if file == clip::FILE {
        return Some(("clip", "video/mp4"));
    }
    let (kind, ext) = file.split_once('.')?;
    let mime = match ext { "webp" => "image/webp", "png" => "image/png", "jpg" => "image/jpeg", _ => return None };
    matches!(kind, "position" | "aim" | "result").then_some((kind, mime))
}

/// The names in a folder, sorted; none when it can't be read.
pub fn list(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    names
}

/// Whether a lineup's folder has its aim screenshot.
pub fn has_aim(dir: &Path) -> bool {
    list(dir).iter().any(|f| image(f).is_some_and(|(kind, _)| kind == "aim"))
}

/// The URLs of a lineup's pictures by kind, and of its clip. The file's time is in the URL: a replaced one gets
/// a new URL, so caching is safe.
fn files(map: &str, id: &str) -> (Map<String, Value>, Option<Value>) {
    let dir = dir(map, id);
    let (mut images, mut clip) = (Map::new(), None);
    for f in list(&dir) {
        let Some((kind, _)) = image(&f) else { continue };
        let Some(t) = fs::metadata(dir.join(&f)).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()) else { continue };
        let url = json!(format!("/lineup-images/{map}/{id}/{f}?v={}", (t.as_nanos() + 500_000) / 1_000_000));
        if kind == "clip" { clip = Some(url) } else { images.insert(kind.into(), url); }
    }
    (images, clip)
}

/// Changes with anything in the lineup or its files.
fn version(l: &Map<String, Value>, files: &(Map<String, Value>, Option<Value>)) -> String {
    sha256(&json!([l, files.0, files.1]).to_string())[..16].to_string()
}

fn all(user: Option<&User>) -> Result<Vec<Value>, Fail> {
    let mut out = vec![];
    let users = users::load()?;
    for map in list(&PATHS.lineups).iter().filter(|m| js::safe(m)) {
        for id in list(&PATHS.lineups.join(map)).iter().filter(|i| js::safe(i)) {
            let dir = dir(map, id);
            let Ok(mut l) = js::read_object(&dir.join("lineup.json")) else { continue };
            if !can_see(user, &l) {
                continue;
            }
            let files = files(map, id);
            if can_review(user) && l.get("status").is_some_and(|s| s == "pending") {
                l.insert("version".into(), json!(version(&l, &files)));
            }
            // Names are for people who have one here themselves.
            match user {
                None => for k in ["author", "approvedBy", "approvedAt"] {
                    l.shift_remove(k);
                },
                Some(me) => {
                    if wrote(me, &l) {
                        l.insert("mine".into(), json!(true));
                    }
                    if let Some(u) = l.get("authorId").and_then(Value::as_str).and_then(|id| users.by_id(id)) {
                        l.insert("author".into(), json!(u.name)); // as they are called now
                    }
                }
            }
            l.shift_remove("authorId");
            let (images, clip) = files;
            if let Some(clip) = clip {
                l.insert("clip".into(), clip);
            }
            l.insert("id".into(), json!(id));
            l.insert("map".into(), json!(map));
            l.insert("images".into(), Value::Object(images));
            out.push(Value::Object(l));
        }
    }
    Ok(out)
}

fn edit(req: &Req, l: &mut Map<String, Value>) -> Result<(), Fail> {
    let patch = req.json()?;
    let get = |k: &str| patch.get(k).and_then(Value::as_str);
    if let Some(t) = get("title").map(js::trim).filter(|t| !t.is_empty()) {
        l.insert("title".into(), json!(js::cut(t, 120)));
    }
    match get("notes").map(js::trim) {
        Some("") => { l.shift_remove("notes"); }
        Some(n) => { l.insert("notes".into(), json!(js::cut(n, 2000))); }
        None => {}
    }
    for (k, allowed) in [("throw", THROW_KINDS), ("click", CLICKS), ("side", SIDES), ("type", NADE_TYPES)] {
        if one_of(allowed, patch.get(k)) {
            l.insert(k.into(), patch[k].clone());
        }
    }
    if get("click") == Some("") {
        l.shift_remove("click");
    }
    Ok(())
}

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    let p = req.path();
    let m = req.method.as_str();
    if p == "/api/lineups" || p == "/api/lineups/rev" || p.starts_with("/lineup-images/") {
        let user = users::identify(req)?;
        if user.is_none() && !config::public() {
            return Ok(Some(Res::json(401, json!({ "error": "Sign in first.", "name": server_name(), "access": "protected" }))));
        }
        if m != "GET" {
            return Ok(None);
        }
        if let Some(rest) = p.strip_prefix("/lineup-images/") {
            return screenshot(user.as_ref(), rest).map(Some);
        }
        let mut out = json!({ "rev": REV.load(Ordering::Relaxed), "name": server_name(), "access": config::access() });
        if p == "/api/lineups" {
            let lineups = all(user.as_ref())?;
            out["executes"] = Value::Array(executes::all(&lineups));
            out["lineups"] = Value::Array(lineups);
        }
        return Ok(Some(Res::json(200, out)));
    }

    let Some(rest) = p.strip_prefix("/api/lineup/") else { return Ok(None) };
    let (map, id, action) = match rest.split('/').collect::<Vec<_>>()[..] {
        [map, id] => (map, id, None),
        [map, id, action @ ("approve" | "reject")] => (map, id, Some(action)),
        _ => return Ok(None),
    };
    if map.is_empty() || id.is_empty() {
        return Ok(None);
    }
    if !js::safe(map) || !js::safe(id) {
        return Err(refuse(400, "bad id"));
    }
    let Some(user) = users::identify(req)? else { return Err(refuse(401, "Sign in first.")) };
    let _one_at_a_time = lock(&CHANGING);
    let file = dir(map, id).join("lineup.json");
    let Some(mut l) = js::read_object(&file).ok().filter(|l| can_see(Some(&user), l)) else { return Err(refuse(404, "no such lineup")) };
    if let Some(action) = action {
        if m != "POST" {
            return Ok(None);
        }
        if !can_review(Some(&user)) {
            return Err(refuse(403, "Only an admin or a publisher can review suggestions."));
        }
        if l.get("status").is_none_or(|s| s != "pending") {
            return Err(refuse(400, "This lineup is not waiting for review."));
        }
        if action == "approve" {
            // Its author can still change it: only what the reviewer looked at is published.
            if req.json()?.get("version").is_none_or(|v| *v != version(&l, &files(map, id))) {
                return Err(refuse(409, "This lineup was just changed. Look at it again."));
            }
            l.shift_remove("status");
            l.insert("approvedBy".into(), json!(user.name));
            l.insert("approvedAt".into(), json!(js::now()));
            save(&file, l)?;
            bump();
            js::log(format!("[lineups] {} approved {map}/{id}", user.name));
        } else {
            trash(map, id)?;
            js::log(format!("[lineups] {} rejected {map}/{id}", user.name));
        }
        return Ok(Some(Res::json(200, json!({ "ok": true }))));
    }
    if m != "PATCH" && m != "DELETE" {
        return Ok(None);
    }
    if !(if m == "DELETE" { can_delete(&user, &l) } else { can_change(&user, &l) }) {
        return Err(refuse(403, "You cannot change this lineup."));
    }
    if m == "PATCH" {
        edit(req, &mut l)?;
        if req.json()?.get("removeClip").is_some_and(|v| js::truthy(Some(v))) {
            trash_clip(map, id)?;
        }
        save(&file, l.clone())?;
        bump();
        return Ok(Some(Res::json(200, Value::Object(l))));
    }
    trash(map, id)?;
    js::log(format!("[lineups] deleted {map}/{id} from the site, by {}", user.name));
    Ok(Some(Res::json(200, json!({ "ok": true }))))
}

fn screenshot(user: Option<&User>, rest: &str) -> Result<Res, Fail> {
    let none = || refuse(404, "not found");
    let [map, id, name] = rest.split('/').collect::<Vec<_>>()[..] else { return Err(none()) };
    let (_, mime) = image(name).filter(|_| js::safe(map) && js::safe(id)).ok_or_else(none)?;
    js::read_object(&dir(map, id).join("lineup.json")).ok().filter(|l| can_see(user, l)).ok_or_else(none)?;
    let body = Content::file(&dir(map, id).join(name)).map_err(|_| none())?;
    // private: a CDN must not hand it to others
    Ok(Res { status: 200, headers: vec![("content-type", mime.into()), ("cache-control", "private, max-age=31536000, immutable".into())], body })
}
