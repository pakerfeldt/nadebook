//! The Nadebook server: the built site from dist/, the lineups API, the capture API and users (signing in,
//! roles). Settings come from environment variables: see config.rs. Commands: see cli.rs.
mod capture;
mod cli;
mod clip;
mod config;
mod crosshair;
mod executes;
mod http;
mod js;
mod lineups;
mod net;
mod program;
mod steam;
mod users;
mod validate;

use bytes::Bytes;
use config::PATHS;
use http::{Body, Content, Req, Res};
use http_body_util::{BodyExt, Limited};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::{rt::{TokioIo, TokioTimer}, server::graceful::GracefulShutdown};
use js::{Fail, log, refuse};
use std::{collections::HashMap, convert::Infallible, net::{Ipv4Addr, Ipv6Addr}, path::Path, process::ExitCode, sync::{Arc, LazyLock, Mutex}, time::Duration};
use tokio::{net::TcpListener, signal::unix::{SignalKind, signal}, sync::{self, Semaphore}, task::spawn_blocking, time::timeout};

// On every response. The Content-Security-Policy is a second line of defence: should HTML from a user ever end
// up in a page, the browser still runs only the site's own script files (no inline scripts, no onerror="...").
// 'unsafe-inline' for styles: style="--ar: ..." on the radar. blob: for clips, which the page loads whole first.
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/// More connections than this wait their turn.
const CONNECTIONS: usize = 1000;
/// Uploads are kept in memory while they come in: only so many at once, and one per user.
static UPLOADS: Semaphore = Semaphore::const_new(4);
static UPLOADING: LazyLock<Mutex<HashMap<String, Arc<sync::Mutex<()>>>>> = LazyLock::new(Default::default);

/// The largest body each part of the API takes.
fn max_body(path: &str) -> usize {
    match path {
        p if p.starts_with("/api/capture/clip/") => clip::MAX_BYTES,
        p if p.starts_with("/api/capture") => 32 << 20,
        "/api/settings/crosshair" => 10_000,
        _ => 100_000,
    }
}

/// Files from dist/. The site routes with #/..., so anything else that isn't a file is a 404.
fn site_file(req: &Req) -> Option<Res> {
    if !req.is("GET") && !req.is("HEAD") {
        return None;
    }
    let path = percent_encoding::percent_decode_str(req.path()).decode_utf8().ok()?;
    let path = if path == "/" { "/index.html" } else { &*path };
    if path.ends_with('/') || path.contains(['\0', '\\']) || path.split('/').any(|part| part == "..") {
        return None;
    }
    let file = PATHS.site.join(path.trim_start_matches('/'));
    if !file.is_file() {
        return None;
    }
    let mime = match Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    // Built assets have a hash in their name; index.html must always be fresh; the rest (radars) rarely change.
    let cache = if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else if path == "/index.html" { "no-cache" } else { "public, max-age=86400" };
    Some(Res { status: 200, headers: vec![("content-type", mime.into()), ("cache-control", cache.into())], body: Content::file(&file).ok()? })
}

type Handler = fn(&Req) -> Result<Option<Res>, Fail>;

fn answer(req: &Req) -> Res {
    let handlers: [(&str, Handler); 6] =
        [("users", users::handle), ("capture", capture::handle), ("app", program::handle), ("settings", crosshair::handle), ("lineups", lineups::handle), ("executes", executes::handle)];
    for (part, handle) in handlers {
        match handle(req) {
            Ok(None) => {}
            Ok(Some(res)) => return res,
            Err(e) => return failed(part, e),
        }
    }
    site_file(req).unwrap_or_else(|| Res { status: 404, headers: vec![("content-type", "text/plain".into())], body: "not found".into() })
}

fn failed(part: &str, e: Fail) -> Res {
    match e.status {
        Some(status) => Res::error(status, &e.message),
        None => {
            log(format!("[{part}] error: {}", e.message));
            Res::error(500, "Something went wrong on the server.")
        }
    }
}

async fn respond(req: Request<Incoming>, peer: String) -> Res {
    if req.uri().path_and_query().is_some_and(|p| p.as_str() == "/healthz") {
        return Res { status: 200, body: "ok".into(), ..Default::default() };
    }
    let base = url::Url::parse("http://x").unwrap();
    let Some(url) = req.uri().path_and_query().and_then(|p| base.join(p.as_str()).ok()) else { return Res { status: 400, ..Default::default() } };
    // "//x/api/users" or "/x/../api/users": a proxy in front may have rules for paths, so no other spellings.
    if req.uri().path() != url.path() {
        return Res::error(400, "bad address");
    }
    let (head, incoming) = req.into_parts();
    let mut req = Req { method: head.method, url, headers: head.headers, body: Body::Read(Bytes::new()), peer };
    let changes = req.is("POST") || req.is("PUT") || req.is("PATCH");
    if (changes || req.is("DELETE")) && req.from_another_site() {
        return Res::error(403, "This request came from another site.");
    }
    let mut _my_turn = None;
    if req.path().starts_with("/api/capture") {
        // Uploads are large: first see who it is.
        let (back, who) = match spawn_blocking(move || { let who = capture::who(&req); (req, who) }).await {
            Ok(r) => r,
            Err(_) => return Res::error(500, "Something went wrong on the server."),
        };
        let user = match who {
            Ok(u) => u.name,
            Err(e) => return failed("capture", e),
        };
        req = back;
        if changes {
            let mine = js::lock(&UPLOADING).entry(user).or_default().clone();
            _my_turn = Some((mine.lock_owned().await, UPLOADS.acquire().await));
        }
    }
    if changes {
        let limit = if _my_turn.is_some() { 300 } else { 30 };
        req.body = match timeout(Duration::from_secs(limit), Limited::new(incoming, max_body(req.path())).collect()).await {
            Ok(Ok(b)) => Body::Read(b.to_bytes()),
            Ok(Err(e)) if e.is::<http_body_util::LengthLimitError>() => Body::TooLarge,
            Ok(Err(_)) => return Res::error(400, "The request broke off."),
            Err(_) => return Res::error(408, "The request took too long."),
        };
    }
    spawn_blocking(move || answer(&req)).await.unwrap_or_else(|_| Res::error(500, "Something went wrong on the server."))
}

async fn service(req: Request<Incoming>, peer: String) -> Result<Response<Content>, Infallible> {
    let https = req.headers().get("x-forwarded-proto").is_some_and(|p| p.as_bytes().eq_ignore_ascii_case(b"https"));
    let res = respond(req, peer).await;
    let mut out = Response::builder().status(res.status).header("content-security-policy", CSP).header("x-content-type-options", "nosniff").header("referrer-policy", "same-origin");
    if https {
        out = out.header("strict-transport-security", "max-age=15552000");
    }
    for (k, v) in &res.headers {
        out = out.header(*k, v);
    }
    Ok(out.body(res.body).unwrap_or_else(|_| {
        let mut r = Response::new(Content::default());
        *r.status_mut() = hyper::StatusCode::INTERNAL_SERVER_ERROR;
        r
    }))
}

/// The first admin of a new server: NADEBOOK_ADMIN=<name> (or `nadebook user add <name> admin`).
fn first_admin() -> Result<(), Fail> {
    let Some(name) = config::var("NADEBOOK_ADMIN") else { return Ok(()) };
    let s = users::load()?;
    if s.users.iter().any(|u| u.role == "admin") {
        return Ok(());
    }
    if s.find(&name).is_some() {
        users::update(|now| {
            now.find_mut(&name).ok_or_else(|| refuse(404, "No such user."))?.role = "admin".into();
            Ok(())
        })?;
        log(format!("{name} is the admin (NADEBOOK_ADMIN)."));
        return Ok(());
    }
    // Invited before, but not signed up yet: a new link.
    let again = users::update(|now| Ok(now.invite_for(&name).map(|i| { i.role = "admin".into(); i.set_link() })))?;
    let token = match again { Some(t) => t, None => users::invite("admin", Some(&name), "")?.1 };
    log(format!("{name} will be the admin (NADEBOOK_ADMIN)."));
    log(format!("Sign-up link for {name}, valid 7 days: {}", config::link(&token)));
    Ok(())
}

async fn serve() -> Result<(), Fail> {
    std::fs::create_dir_all(&PATHS.lineups)?;
    let port: u16 = config::var("PORT").and_then(|p| p.parse().ok()).filter(|p| *p != 0).unwrap_or(8080);
    let listener = match TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)).await {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(e.into()),
        Err(_) => TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await?, // no IPv6 here
    };
    users::update(|_| Ok(()))?; // saves the ids of users who had none
    lineups::migrate()?;
    if let Err(e) = first_admin() {
        log(format!("NADEBOOK_ADMIN: {}", e.message));
    }
    let name = config::env_name().map(|n| format!(" - {n}")).unwrap_or_default();
    let who = if config::public() { "anyone can see published lineups" } else { "sign in to see anything; NADEBOOK_ACCESS=public opens it" };
    log(format!("Nadebook{name} on port {port}, data in {}, {} ({who})", PATHS.data.display(), config::access()));
    log(match program::info() {
        Some(i) => format!("Capture program v{}: {}", i.version, i.download),
        None => "No capture program to offer (no build, NADEBOOK_APP=off, or a build of your own without NADEBOOK_APP=own)".into(),
    });
    if let Some(problem) = config::steam_problem() {
        log(problem);
    }
    let all = users::load()?;
    log(if all.users.iter().any(|u| u.role == "admin") {
        format!("{} user(s): {}", all.users.len(), all.users.iter().map(|u| format!("{} ({})", u.name, u.role)).collect::<Vec<_>>().join(", "))
    } else {
        "No admin yet: set NADEBOOK_ADMIN=<name>, or run \"nadebook user add <name> admin\", and open the sign-up link it prints".into()
    });

    // Old trash goes, at the start and every day.
    tokio::spawn(async {
        loop {
            let _ = spawn_blocking(lineups::empty_trash).await;
            tokio::time::sleep(Duration::from_secs(86400)).await;
        }
    });

    let room = Arc::new(Semaphore::new(CONNECTIONS));
    let graceful = GracefulShutdown::new();
    let (mut term, mut int) = (signal(SignalKind::terminate())?, signal(SignalKind::interrupt())?);
    loop {
        tokio::select! {
            got = async { (room.clone().acquire_owned().await, listener.accept().await) } => match got {
                (place, Ok((stream, peer))) => {
                    let _ = stream.set_nodelay(true);
                    let peer = peer.ip().to_canonical().to_string();
                    let connection = hyper::server::conn::http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(60))
                        .serve_connection(TokioIo::new(net::Impatient::new(stream)), service_fn(move |req| service(req, peer.clone())));
                    let connection = graceful.watch(connection);
                    tokio::spawn(async move { let _ = connection.await; drop(place); });
                }
                (_, Err(e)) => { // out of file handles, for example: wait a little instead of spinning
                    log(format!("cannot take a connection: {e}"));
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            },
            _ = term.recv() => break,
            _ = int.recv() => break,
        }
    }
    let _ = timeout(Duration::from_secs(8), graceful.shutdown()).await;
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let done = match args.first().map(String::as_str) {
        None => tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(Fail::from).and_then(|rt| {
            let done = rt.block_on(serve());
            rt.shutdown_timeout(Duration::from_secs(1));
            done
        }),
        Some("user") => cli::user(&args[1..]),
        Some("name") => cli::name(&args[1..]),
        _ => { println!("{}", cli::USAGE); Ok(()) }
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => { eprintln!("{}", e.message); ExitCode::FAILURE }
    }
}
