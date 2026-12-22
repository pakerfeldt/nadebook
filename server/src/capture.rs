//! Capture API: the capture program on a player's PC sends its finished lineups here.
//!
//! Every request carries "Authorization: Bearer <app key>". A user makes app keys on the site (see users.rs).
//! Their name and id are stamped on every lineup they send, and only they can update it from the game afterwards. A
//! contributor's new lineups are suggestions (status "pending") until an admin or publisher approves them on
//! the site; so are later updates to an approved one.
//!
//!   GET  /api/capture/ping     check the URL and key: { ok, name, role, app, crosshair } (also the program's
//!                              heartbeat, every 30 seconds; app = the version of the capture program this server
//!                              offers, or null;
//!                              crosshair = this server's practice crosshair, see crosshair.rs)
//!   POST /api/capture/lineup   a saved lineup or an update to it:
//!                              { name: "<id>~<n>", lineup: {...}, images: { "aim.jpg": "<base64>", ... } }
//!                              (refused without an aim screenshot, sent now or before)
//!   PUT  /api/capture/clip/<map>/<id>       a lineup's clip (an MP4), after the lineup itself; the program's own id
//!   DELETE /api/capture/lineup/<map>/<id>   remove one of your own lineups (moved to the trash folder)
use crate::{
    clip, config::MAPS, crosshair, http::{Req, Res}, js::{self, Fail, Slots, lock, refuse}, lineups::{self, CHANGING}, program,
    users::{self, User, can_change, can_see, wrote}, validate,
};
use base64::{Engine, alphabet, engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig}};
use image::ImageDecoder;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, fs, sync::{LazyLock, Mutex}};

/// What the site can change and the game sends too.
const BOTH: [&str; 4] = ["throw", "click", "side", "type"];
/// Those, as each lineup last got them from the game, so a later update from the game (F7, F8)
/// does not undo a change made on the site.
static FROM_GAME: LazyLock<Mutex<HashMap<String, [Option<Value>; 4]>>> = LazyLock::new(Default::default);

/// The lineup's id on the site: the one from the capture program (its date and time). Addresses must not show
/// who made a lineup, so when someone else already has that id, a number is added. With what is stored for
/// this user's lineup, if it's an update. Call it holding CHANGING.
fn place(map: &str, app_id: &str, user: &User) -> Result<(String, Option<Map<String, Value>>), Fail> {
    let mut free = None;
    for n in 1..=50 {
        let id = if n == 1 { app_id.to_string() } else { format!("{app_id}-{n}") };
        let file = lineups::dir(map, &id).join("lineup.json");
        if !file.try_exists()? {
            free.get_or_insert(id);
            continue;
        }
        let l = js::read_object(&file)?;
        if wrote(user, &l) {
            return Ok((id, Some(l)));
        }
    }
    free.map(|id| (id, None)).ok_or_else(|| refuse(409, "too many lineups with this id"))
}

fn map_id(bsp: &str) -> Option<&'static str> {
    let id = ["de_", "cs_", "ar_"].iter().find_map(|p| bsp.strip_prefix(p)).unwrap_or(bsp);
    MAPS.iter().find(|m| *m == id).map(String::as_str)
}

// Even a tiny file can hold a huge picture, so only one at a time, and none larger than an 8K screen or so.
static CONVERTING: Slots = Slots::new(1);
const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 40_000_000;

/// A PNG or JPEG as WebP, or None when it isn't a picture.
fn webp(picture: &[u8]) -> Option<Vec<u8>> {
    CONVERTING.run(|| {
        let mut reader = image::ImageReader::new(std::io::Cursor::new(picture)).with_guessed_format().ok()?;
        let mut limits = image::Limits::default();
        (limits.max_image_width, limits.max_image_height, limits.max_alloc) = (Some(MAX_SIDE), Some(MAX_SIDE), Some(MAX_PIXELS * 4));
        reader.limits(limits);
        let decoder = reader.into_decoder().ok()?;
        let (w, h) = decoder.dimensions();
        if w as u64 * h as u64 > MAX_PIXELS {
            return None;
        }
        let img = image::DynamicImage::from_decoder(decoder).ok()?;
        let (w, h) = (img.width(), img.height());
        let mut config = webp::WebPConfig::new().ok()?;
        config.quality = 82.0;
        config.use_sharp_yuv = 1; // or thin coloured lines, such as the crosshair, lose their colour
        let out = if img.color().has_alpha() {
            webp::Encoder::from_rgba(&img.into_rgba8(), w, h).encode_advanced(&config)
        } else {
            webp::Encoder::from_rgb(&img.into_rgb8(), w, h).encode_advanced(&config)
        };
        out.ok().map(|m| m.to_vec())
    })
}

fn import(user: &User, msg: &Value) -> Result<Value, Fail> {
    let none = Value::Null;
    let data = msg.get("lineup").unwrap_or(&none);
    let app_id = match data.get("id") {
        Some(id) if !id.is_null() => js::text(Some(id)),
        _ => js::text(msg.get("name")).split('~').next().unwrap_or("").to_string(),
    };
    if !js::safe(&app_id) {
        return Err(refuse(400, "bad lineup id"));
    }
    let bsp = js::text(data.get("map"));
    let map = map_id(&bsp).ok_or_else(|| refuse(400, format!("unknown map \"{bsp}\"")))?;
    let from_game = validate::clean_lineup(data)?; // only known fields, checked, before anything is stored

    // Not a picture: refuse the lineup (400) rather than have the program send it again and again.
    const LENIENT: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));
    let mut pictures = vec![];
    for (name, b64) in msg.get("images").and_then(Value::as_object).into_iter().flatten() {
        let kind = name.strip_suffix(".png").or_else(|| name.strip_suffix(".jpg")).filter(|k| matches!(*k, "position" | "aim" | "result"));
        let (Some(kind), Some(b64)) = (kind, b64.as_str()) else { continue };
        let picture = LENIENT.decode(b64).ok().and_then(|p| webp(&p)).ok_or_else(|| refuse(400, format!("{name} is not a readable image")))?;
        pictures.push((format!("{kind}.webp"), picture));
    }

    let _one_at_a_time = lock(&CHANGING);
    let (id, existing) = place(map, &app_id, user)?;
    let dir = lineups::dir(map, &id);
    let file = dir.join("lineup.json");
    // An update may leave out pictures that were sent before, but no lineup goes without its aim.
    if !pictures.iter().any(|(name, _)| name == "aim.webp") && !lineups::has_aim(&dir) {
        return Err(refuse(400, "the aim screenshot is missing"));
    }
    let contributor = user.role == "contributor";
    if contributor && existing.is_none() {
        room_for(user, pictures.iter().map(|(_, p)| p.len() as u64).sum())?;
    }
    // A lineup is one throw. Up to v24 the program took later throws for new attempts at the same lineup.
    let other_throw = existing.as_ref().is_some_and(|old| js::truthy(old.get("throwCmd")) && old.get("throwCmd") != from_game.get("throwCmd"));
    if let Some(old) = existing.as_ref().filter(|_| other_throw && pictures.is_empty()) {
        let status = old.get("status").and_then(Value::as_str).unwrap_or("published");
        return Ok(json!({ "ok": true, "map": map, "id": id, "side": old.get("side"), "created": false, "status": status }));
    }
    // Images first, lineup.json last, so the site never shows a lineup without its pictures.
    fs::create_dir_all(&dir)?;
    for (name, picture) in pictures {
        let new = dir.join(format!(".new-{name}"));
        fs::write(&new, picture)?;
        fs::rename(new, dir.join(name))?;
    }
    let mut out = match &existing {
        Some(old) if other_throw => old.clone(), // only its new picture
        _ => from_game.clone(),
    };
    out.insert("author".into(), json!(user.name));
    out.insert("authorId".into(), json!(user.id));
    let mut last = lock(&FROM_GAME);
    if let Some(old) = &existing {
        // Review state and dates stay as they are.
        for k in ["status", "created", "approvedBy", "approvedAt"] {
            if js::truthy(old.get(k)) {
                out.insert(k.into(), old[k].clone());
            }
        }
        // A contributor can't change what was already approved: their update goes back to review.
        if contributor {
            back_to_review(&mut out);
        }
        // What was edited on the site wins over the game.
        if let Some(t) = old.get("title") {
            out.insert("title".into(), t.clone());
        }
        if js::truthy(old.get("notes")) {
            out.insert("notes".into(), old["notes"].clone());
        }
        let last = last.get(&format!("{map}/{id}"));
        for (i, k) in BOTH.iter().enumerate() {
            if js::truthy(old.get(*k)) && last.is_none_or(|l| l[i].as_ref() != old.get(*k)) {
                out.insert(k.to_string(), old[*k].clone());
            }
        }
    } else {
        out.insert("created".into(), json!(js::now()));
        if contributor {
            out.insert("status".into(), json!("pending"));
        }
    }
    if !other_throw {
        last.insert(format!("{map}/{id}"), BOTH.map(|k| from_game.get(k).cloned()));
    }
    drop(last);
    let status = out.get("status").and_then(Value::as_str).unwrap_or("published").to_string();
    let what = if existing.is_some() { "updated" } else if status == "pending" { "suggested" } else { "new" };
    let log = format!("[capture] {what} {map}/{id} ({}) by {}", js::text(out.get("title")), user.name);
    let side = out.get("side").cloned();
    lineups::save(&file, out)?;
    js::log(log);
    lineups::bump();
    Ok(json!({ "ok": true, "map": map, "id": id, "side": side, "created": existing.is_none(), "status": status }))
}

/// A contributor's suggestions, and what they deleted of their own, may take only so much space.
fn room_for(user: &User, more: u64) -> Result<(), Fail> {
    const MOST: usize = 100;
    const MOST_BYTES: u64 = 1 << 30;
    let (count, bytes) = lineups::unreviewed(user);
    if count >= MOST || bytes + more > MOST_BYTES {
        return Err(refuse(400, "you have too many suggestions waiting for review"));
    }
    Ok(())
}

fn back_to_review(l: &mut Map<String, Value>) {
    if l.get("status").is_none_or(|s| s != "pending") {
        l.insert("status".into(), json!("pending"));
        l.shift_remove("approvedBy");
        l.shift_remove("approvedAt");
    }
}

fn add_clip(user: &User, map: &str, app_id: &str, video: &[u8]) -> Result<Value, Fail> {
    clip::check(video)?;
    let none = || refuse(404, "no such lineup");
    let map = map_id(map).ok_or_else(none)?;
    let _one_at_a_time = lock(&CHANGING);
    let (id, Some(mut l)) = place(map, app_id, user)? else { return Err(none()) };
    if user.role == "contributor" {
        room_for(user, video.len() as u64)?;
    }
    let dir = lineups::dir(map, &id);
    let new = dir.join(format!(".new-{}", clip::FILE));
    fs::write(&new, video)?;
    // Before the clip shows: a contributor's change to an approved lineup is reviewed again.
    if user.role == "contributor" {
        back_to_review(&mut l);
        lineups::save(&dir.join("lineup.json"), l)?;
    }
    fs::rename(new, dir.join(clip::FILE))?;
    js::log(format!("[capture] clip for {map}/{id} ({} kB) by {}", video.len() / 1000, user.name));
    lineups::bump();
    Ok(json!({ "ok": true, "map": map, "id": id }))
}

/// A user can delete their own lineups (e.g. a mistake, straight from the capture program).
fn delete(user: &User, map: &str, id: &str) -> Result<Value, Fail> {
    let _one_at_a_time = lock(&CHANGING);
    let file = lineups::dir(map, id).join("lineup.json");
    if !MAPS.iter().any(|m| m == map) || !file.is_file() {
        return Err(refuse(404, "no such lineup"));
    }
    let l = js::read_object(&file)?;
    if !can_see(Some(user), &l) {
        return Err(refuse(404, "no such lineup")); // not even that there is one
    }
    if !can_change(user, &l) {
        return Err(refuse(403, "you cannot delete this lineup"));
    }
    lineups::trash(map, id)?;
    lock(&FROM_GAME).remove(&format!("{map}/{id}"));
    js::log(format!("[capture] deleted {map}/{id} by {}", user.name));
    Ok(json!({ "ok": true, "map": map, "id": id }))
}

/// Only for paths that start with /api/capture. Also asked before an upload is read: strangers get their
/// 401 without the server taking in their data.
pub fn who(req: &Req) -> Result<User, Fail> {
    users::by_key(req)?.ok_or_else(|| refuse(401, "unknown app key"))
}

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    let p = req.path();
    if !p.starts_with("/api/capture") {
        return Ok(None);
    }
    let user = who(req)?;
    if req.is("POST") || req.is("PUT") {
        lineups::disk_space()?;
    }
    let out = match (req.method.as_str(), p) {
        ("GET", "/api/capture/ping") => {
            let app = program::info().map(|i| i.version);
            json!({ "ok": true, "name": user.name, "role": user.role, "app": app, "crosshair": crosshair::current() })
        }
        ("POST", "/api/capture/lineup") => {
            let body = req.bytes()?;
            let body = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body);
            import(&user, &js::parse_sent(if body.is_empty() { b"{}" } else { body })?)?
        }
        ("PUT", _) => match p.strip_prefix("/api/capture/clip/").and_then(|r| r.split_once('/')) {
            Some((map, id)) if js::safe(map) && js::safe(id) => add_clip(&user, map, id, req.bytes()?)?,
            _ => return Err(refuse(404, "not found")),
        },
        ("DELETE", _) => match p.strip_prefix("/api/capture/lineup/").and_then(|r| r.split_once('/')) {
            Some((map, id)) if js::safe(map) && js::safe(id) => delete(&user, map, id)?,
            _ => return Err(refuse(404, "not found")),
        },
        _ => return Err(refuse(404, "not found")),
    };
    Ok(Some(Res::json(200, out)))
}
