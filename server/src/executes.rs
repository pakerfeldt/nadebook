//! Executes: several of a map's lineups thrown together, by up to five players.
//!
//!   POST   /api/execute/<map>         { title, side, steps } makes one; answers { id }
//!   PUT    /api/execute/<map>/<id>    the same, replaces it
//!   DELETE /api/execute/<map>/<id>    moves it to the trash folder
//! For admins and publishers. Everyone who sees the lineups gets the executes with them, in GET /api/lineups.
//!
//! steps: [{ lineup: <id>, player: 1-5, at: 1, 2, ... }] in throwing order. Nades with the same "at" are thrown
//! at the same time. A step whose lineup is gone (or not for this user to see) is left out of the answer, not of
//! the file: when the lineup comes back, so does the step.
use crate::{
    config::PATHS, http::{Req, Res}, js::{self, Fail, lock, refuse}, lineups::{self, CHANGING, bump, list},
    users::{self, can_review}, validate::{SIDES, one_of},
};
use serde_json::{Map, Value, json};
use std::{collections::HashSet, fs, path::PathBuf};

const MAX_STEPS: usize = 50;
const PLAYERS: u64 = 5;

fn file(map: &str, id: &str) -> PathBuf {
    PATHS.executes.join(map).join(format!("{id}.json"))
}

/// All executes, with only the steps whose lineup is in this list.
pub fn all(lineups: &[Value]) -> Vec<Value> {
    let known: HashSet<_> = lineups.iter().map(|l| (l["map"].as_str(), l["id"].as_str())).collect();
    let mut out = vec![];
    for map in list(&PATHS.executes) {
        for name in list(&PATHS.executes.join(&map)) {
            let Some(id) = name.strip_suffix(".json").filter(|i| js::safe(i)) else { continue };
            let Ok(mut e) = js::read_object(&file(&map, id)) else { continue };
            if let Some(steps) = e.get_mut("steps").and_then(Value::as_array_mut) {
                steps.retain(|s| known.contains(&(Some(map.as_str()), s["lineup"].as_str())));
            }
            e.shift_remove("authorId");
            e.insert("id".into(), json!(id));
            e.insert("map".into(), json!(map));
            out.push(Value::Object(e));
        }
    }
    out.sort_by_key(|e| js::text(e.get("title")).to_lowercase());
    out
}

/// What was sent, checked, into the execute. New steps need a published lineup; those already in it may stay.
fn fill(e: &mut Map<String, Value>, map: &str, sent: &Value) -> Result<(), Fail> {
    let title = js::trim(sent.get("title").and_then(Value::as_str).unwrap_or(""));
    if title.is_empty() {
        return Err(refuse(400, "Give the execute a name."));
    }
    if !one_of(SIDES, sent.get("side")) {
        return Err(refuse(400, "bad value for \"side\""));
    }
    let sent_steps = sent.get("steps").and_then(Value::as_array).filter(|s| !s.is_empty()).ok_or_else(|| refuse(400, "Add at least one lineup."))?;
    if sent_steps.len() > MAX_STEPS {
        return Err(refuse(400, format!("At most {MAX_STEPS} lineups.")));
    }
    let before: HashSet<String> = e.get("steps").and_then(Value::as_array).into_iter().flatten().map(|s| js::text(s.get("lineup"))).collect();
    let (mut steps, mut last, mut n, mut throwing) = (vec![], 0, 0, HashSet::new());
    for s in sent_steps {
        let bad = || refuse(400, "bad value for \"steps\"");
        let id = s.get("lineup").and_then(Value::as_str).filter(|i| js::safe(i)).ok_or_else(bad)?;
        let player = s.get("player").and_then(Value::as_u64).filter(|p| (1..=PLAYERS).contains(p)).ok_or_else(bad)?;
        let at = s.get("at").and_then(Value::as_u64).filter(|a| *a >= 1 && *a >= last).ok_or_else(bad)?;
        let l = js::read_object(&lineups::dir(map, id).join("lineup.json")).map_err(|_| refuse(400, "One of the lineups is gone."))?;
        if l.get("status").is_some_and(|s| s == "pending") && !before.contains(id) {
            return Err(refuse(400, "One of the lineups is not published."));
        }
        if at != last {
            n += 1; // 1, 2, 3 without gaps
            throwing.clear();
        }
        if !throwing.insert(player) {
            return Err(refuse(400, format!("Player {player} can't throw two at the same time.")));
        }
        last = at;
        steps.push(json!({ "lineup": id, "player": player, "at": n }));
    }
    e.insert("title".into(), json!(js::cut(title, 120)));
    e.insert("side".into(), sent["side"].clone());
    e.insert("steps".into(), Value::Array(steps));
    Ok(())
}

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    let Some(rest) = req.path().strip_prefix("/api/execute/") else { return Ok(None) };
    let (map, id) = match rest.split('/').collect::<Vec<_>>()[..] {
        [map] if req.is("POST") => (map, None),
        [map, id] if req.is("PUT") || req.is("DELETE") => (map, Some(id)),
        _ => return Ok(None),
    };
    if !js::safe(map) || !id.is_none_or(js::safe) {
        return Err(refuse(400, "bad id"));
    }
    let Some(user) = users::identify(req)? else { return Err(refuse(401, "Sign in first.")) };
    if !can_review(Some(&user)) {
        return Err(refuse(403, "Only an admin or a publisher can change executes."));
    }
    let _one_at_a_time = lock(&CHANGING);
    let mut e = match id {
        Some(id) => js::read_object(&file(map, id)).map_err(|_| refuse(404, "no such execute"))?,
        None => Map::new(),
    };
    if let (Some(id), true) = (id, req.is("DELETE")) {
        fs::create_dir_all(&PATHS.trash)?;
        fs::rename(file(map, id), PATHS.trash.join(format!("execute-{map}-{id}-{}.json", js::now_ms())))?;
        bump();
        js::log(format!("[executes] {} deleted {map}/{id}", user.name));
        return Ok(Some(Res::json(200, json!({ "ok": true }))));
    }
    fill(&mut e, map, &req.json()?)?;
    let id = match id {
        Some(id) => { e.insert("updated".into(), json!(js::now())); id.to_string() }
        None => {
            e.insert("authorId".into(), json!(user.id));
            e.insert("created".into(), json!(js::now()));
            users::random::<5>().iter().map(|b| format!("{b:02x}")).collect()
        }
    };
    fs::create_dir_all(PATHS.executes.join(map))?;
    js::write_json(&file(map, &id), &Value::Object(e))?;
    bump();
    js::log(format!("[executes] {} saved {map}/{id}", user.name));
    Ok(Some(Res::json(200, json!({ "id": id }))))
}
