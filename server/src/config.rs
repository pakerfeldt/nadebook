//! Server settings, all from environment variables and all optional:
//!
//!   PORT                port to listen on (default 8080)
//!   NADEBOOK_NAME       this server's name: the site's title becomes "Nadebook - <name>"
//!   NADEBOOK_ACCESS     "protected" (default): only signed-in users see anything. "public": anyone can see
//!                       the published lineups; signing in is only for submitting, editing and reviewing.
//!   NADEBOOK_ADMIN      a name: on start, if there is no admin yet, this user is made (or promoted to) admin
//!                       and a sign-up link is printed in the log. Does nothing once an admin exists.
//!   NADEBOOK_URL        the site's public address, for whole sign-up links and for Steam.
//!   NADEBOOK_STEAM      "invited": people with a sign-up link can use Steam instead of a password. Needs
//!                       NADEBOOK_URL. "off" (default).
//!   NADEBOOK_PROXY      where visitors' addresses come from, for the sign-in limits: "cloudflare"
//!                       (CF-Connecting-IP) or "forwarded" (X-Forwarded-For, set by your reverse proxy).
//!                       Unset: the connection itself. Only set it when every request passes that proxy.
//!   NADEBOOK_APP        where people get the capture program. "github" (default): from the releases of the
//!                       repository it was built for. "own": this server hands out its build. "off": nowhere.
//!   NADEBOOK_APP_DIR    where the capture program's build is (default dist-app/).
//!   NADEBOOK_DATA       folder for lineups, trash and users (the Docker image uses /data).
//!                       Unset: content/ and data/ in the current folder (development).
use std::{env, path::PathBuf, sync::LazyLock};

pub struct Paths {
    pub data: PathBuf,
    pub lineups: PathBuf,
    pub trash: PathBuf,
    pub executes: PathBuf,
    pub users: PathBuf,
    pub server_conf: PathBuf,
    pub site: PathBuf,
    pub app: PathBuf,
}

/// A variable, trimmed; None when unset or empty.
pub fn var(name: &str) -> Option<String> {
    env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

pub static PATHS: LazyLock<Paths> = LazyLock::new(|| {
    let root = env::current_dir().expect("the current folder");
    let data = var("NADEBOOK_DATA").map(|d| root.join(d));
    let (d, lineups, trash, executes) = match &data {
        Some(d) => (d.clone(), d.join("lineups"), d.join("trash"), d.join("executes")),
        None => (root.join("data"), root.join("content/lineups"), root.join("content/.trash"), root.join("content/executes")),
    };
    Paths {
        lineups,
        trash,
        executes,
        users: d.join("users.json"),
        server_conf: d.join("server.json"),
        data: d,
        site: root.join("dist"),
        app: root.join(var("NADEBOOK_APP_DIR").unwrap_or_else(|| "dist-app".into())),
    }
});

/// The ids of the maps the site knows.
pub static MAPS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let maps: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../src/maps.json")).expect("maps.json");
    maps.iter().filter_map(|m| m["id"].as_str().map(String::from)).collect()
});

fn lower(name: &str) -> String {
    var(name).unwrap_or_default().to_lowercase()
}
#[derive(PartialEq)]
pub enum App {
    Github,
    Own,
    Off,
}
pub fn app() -> App {
    match lower("NADEBOOK_APP").as_str() {
        "own" => App::Own,
        "off" => App::Off,
        _ => App::Github,
    }
}
/// NADEBOOK_NAME. Set, it wins over `nadebook name`.
pub fn env_name() -> Option<String> {
    var("NADEBOOK_NAME")
}
pub fn public() -> bool {
    lower("NADEBOOK_ACCESS") == "public"
}
pub fn access() -> &'static str {
    if public() { "public" } else { "protected" }
}
#[derive(PartialEq)]
pub enum Proxy {
    None,
    Cloudflare,
    Forwarded,
}
pub fn proxy() -> Proxy {
    match lower("NADEBOOK_PROXY").as_str() {
        "cloudflare" => Proxy::Cloudflare,
        "forwarded" => Proxy::Forwarded,
        _ => Proxy::None,
    }
}
/// NADEBOOK_URL without a trailing slash, or a placeholder.
pub fn public_url() -> Option<String> {
    var("NADEBOOK_URL").map(|u| u.trim_end_matches('/').to_string()).filter(|u| !u.is_empty())
}
/// Whether people can sign in through Steam.
pub fn steam() -> bool {
    lower("NADEBOOK_STEAM") == "invited" && public_url().is_some()
}
/// Why NADEBOOK_STEAM does nothing, if it is set and doesn't.
pub fn steam_problem() -> Option<&'static str> {
    match lower("NADEBOOK_STEAM").as_str() {
        "" | "off" => None,
        "invited" if public_url().is_some() => None,
        "invited" => Some("NADEBOOK_STEAM needs NADEBOOK_URL, the site's public address. Signing in through Steam is off."),
        _ => Some("NADEBOOK_STEAM must be \"invited\" or \"off\". Signing in through Steam is off."),
    }
}
pub fn link(token: &str) -> String {
    format!("{}/#/signup/{token}", public_url().unwrap_or_else(|| "<the site address>".into()))
}
