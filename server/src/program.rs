//! The capture program: which version goes with this server, and where to get it (see config.rs).
//!
//!   GET /api/app             { version, updates, size, built, download }, or 404 when it isn't offered
//!   GET /api/app/download    the zip, when this server hands out its own build
//!
//! The first needs a user: a session (the site) or an app key (the program, which checks for updates).
//! "updates" is the address built into the program. A program only updates from its own address, so when
//! this is another one it leaves the choice to the player: a site can't put its own program on their PC.
use crate::{config::{self, App, PATHS}, http::{Content, Req, Res}, js::{self, Fail}, users};
use serde_json::{Map, Value, json};
use std::path::PathBuf;

pub struct Info {
    pub version: u64,
    pub download: String,
    info: Map<String, Value>,
    /// The zip and its name, when this server hands it out.
    file: Option<(PathBuf, String)>,
}

/// From the build's app.json. None when there is none, or it isn't offered.
pub fn info() -> Option<Info> {
    let app = config::app();
    if app == App::Off {
        return None;
    }
    let info = js::read_object(&PATHS.app.join("app.json")).ok()?;
    let version = info.get("version")?.as_u64()?;
    if app == App::Own {
        let name = PathBuf::from(info.get("file")?.as_str()?).file_name()?.to_str()?.to_string();
        let file = PATHS.app.join(&name);
        return file.is_file().then(|| Info { version, download: "/api/app/download".into(), info, file: Some((file, name)) });
    }
    let repo = info.get("updates")?.as_str()?;
    // A build for a site of its own is only offered with NADEBOOK_APP=own.
    repo.starts_with("https://github.com/").then(|| {
        let download = format!("{repo}/releases/download/app-v{version}/Nadebook-v{version}.zip");
        Info { version, download, info: info.clone(), file: None }
    })
}

pub fn handle(req: &Req) -> Result<Option<Res>, Fail> {
    let download = match req.path() {
        "/api/app" => false,
        "/api/app/download" => true,
        _ => return Ok(None),
    };
    if !req.is("GET") && !req.is("HEAD") {
        return Ok(Some(Res::error(405, "GET only")));
    }
    if !download && users::identify(req)?.is_none() && users::by_key(req)?.is_none() {
        return Ok(Some(Res::error(401, "Sign in first.")));
    }
    let Some(app) = info() else {
        return Ok(Some(Res::error(404, "This server does not offer the capture program.")));
    };
    if !download {
        let mut out = Map::new();
        for k in ["version", "updates", "size", "sha256", "built"] {
            // Programs before v22 update from the server they are connected to, and need the checksum.
            if k == "sha256" && app.file.is_none() {
                continue;
            }
            if let Some(v) = app.info.get(k) {
                out.insert(k.into(), v.clone());
            }
        }
        out.insert("download".into(), json!(app.download));
        return Ok(Some(Res::json(200, Value::Object(out))));
    }
    let Some((file, name)) = app.file else {
        return Ok(Some(Res::error(404, "This server does not hand out the capture program itself.")));
    };
    Ok(Some(Res {
        status: 200,
        headers: vec![
            ("content-type", "application/zip".into()),
            ("content-disposition", format!("attachment; filename=\"{name}\"")),
            ("cache-control", "private, no-cache".into()),
        ],
        body: Content::file(&file)?,
    }))
}
