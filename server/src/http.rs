//! A request and a response, as the handlers see them.
use crate::{config, js::{self, Fail, refuse}};
use bytes::Bytes;
use hyper::{HeaderMap, Method, body::{Frame, SizeHint}};
use serde_json::Value;
use std::{fs::File, path::Path, pin::Pin, task::{Context, Poll, ready}};
use tokio::io::{AsyncRead, ReadBuf};

pub enum Body {
    Read(Bytes),
    TooLarge,
}

pub struct Req {
    pub method: Method,
    pub url: url::Url,
    pub headers: HeaderMap,
    pub body: Body,
    /// The other end of the connection (which may be a proxy).
    pub peer: String,
}

impl Req {
    pub fn path(&self) -> &str {
        self.url.path()
    }
    pub fn is(&self, method: &str) -> bool {
        self.method.as_str() == method
    }
    /// A header's value; several of the same are joined.
    pub fn header(&self, name: &str) -> Option<String> {
        let all: Vec<_> = self.headers.get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
        (!all.is_empty()).then(|| all.join(if name == "cookie" { "; " } else { ", " }))
    }
    pub fn cookie(&self, name: &str) -> Option<String> {
        self.header("cookie")?.split(';').filter_map(|p| p.split_once('=')).find(|(k, _)| k.trim() == name).map(|(_, v)| v.trim().to_string()).filter(|v| !v.is_empty())
    }
    pub fn bytes(&self) -> Result<&Bytes, Fail> {
        match &self.body {
            Body::Read(b) => Ok(b),
            Body::TooLarge => Err(refuse(413, "too large")),
        }
    }
    /// Only JSON: a form on another site can't send that without asking the browser first.
    pub fn need_json(&self) -> Result<(), Fail> {
        if self.header("content-type").is_some_and(|c| c.starts_with("application/json")) { Ok(()) } else { Err(refuse(415, "expected JSON")) }
    }
    /// The JSON body; an empty one is {}.
    pub fn json(&self) -> Result<Value, Fail> {
        self.need_json()?;
        let b = self.bytes()?;
        let v = if b.is_empty() { Value::Object(Default::default()) } else { js::parse_sent(b)? };
        if v.is_null() { Err(refuse(400, "expected JSON")) } else { Ok(v) }
    }
    /// Whether the visitor uses HTTPS: a proxy says so, or it's the address in NADEBOOK_URL.
    pub fn https(&self) -> bool {
        match self.header("x-forwarded-proto") {
            Some(p) => p.split(',').next().is_some_and(|p| p.trim().eq_ignore_ascii_case("https")),
            None => config::public_url().and_then(|u| url::Url::parse(&u).ok()).is_some_and(|u| u.scheme() == "https" && self.header("host") == host(&u)),
        }
    }
    /// Whether another site had the browser send this. Cookies come along with requests from other services on
    /// the same domain (SameSite only stops other domains), so nothing may be changed by those.
    pub fn from_another_site(&self) -> bool {
        // Browsers say it themselves on HTTPS and localhost; otherwise compare the addresses.
        if let Some(site) = self.header("sec-fetch-site") {
            return site != "same-origin" && site != "none";
        }
        let Some(origin) = self.header("origin") else { return false }; // not a browser
        let Some(from) = url::Url::parse(&origin).ok().and_then(|u| host(&u)) else { return true };
        let ours = [self.header("host"), self.header("x-forwarded-host"), config::public_url().and_then(|u| host(&url::Url::parse(&u).ok()?))];
        !ours.iter().flatten().any(|h| h.eq_ignore_ascii_case(&from))
    }
}

/// "example.com" or "example.com:8080", as in a Host header.
fn host(u: &url::Url) -> Option<String> {
    let h = u.host_str()?;
    Some(u.port().map_or(h.to_string(), |p| format!("{h}:{p}")))
}

/// What is sent back: a few bytes, or a file that is read while it is sent, so that many slow downloads don't
/// fill the memory.
pub enum Content {
    Bytes(Bytes),
    File(tokio::fs::File, u64),
}
impl Default for Content {
    fn default() -> Self {
        Content::Bytes(Bytes::new())
    }
}
impl<T: Into<Bytes>> From<T> for Content {
    fn from(b: T) -> Self {
        Content::Bytes(b.into())
    }
}
impl Content {
    pub fn file(path: &Path) -> std::io::Result<Content> {
        let f = File::open(path)?;
        let size = f.metadata()?.len();
        Ok(Content::File(tokio::fs::File::from_std(f), size))
    }
}
impl hyper::body::Body for Content {
    type Data = Bytes;
    type Error = std::io::Error;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<std::io::Result<Frame<Bytes>>>> {
        match &mut *self {
            Content::Bytes(b) if b.is_empty() => Poll::Ready(None),
            Content::Bytes(b) => Poll::Ready(Some(Ok(Frame::data(std::mem::take(b))))),
            Content::File(_, 0) => Poll::Ready(None),
            Content::File(f, left) => {
                let mut part = vec![0; (*left).min(64 << 10) as usize];
                let mut buf = ReadBuf::new(&mut part);
                ready!(Pin::new(f).poll_read(cx, &mut buf))?;
                let n = buf.filled().len();
                if n == 0 {
                    return Poll::Ready(Some(Err(std::io::ErrorKind::UnexpectedEof.into())));
                }
                *left -= n as u64;
                part.truncate(n);
                Poll::Ready(Some(Ok(Frame::data(part.into()))))
            }
        }
    }
    fn is_end_stream(&self) -> bool {
        matches!(self, Content::File(_, 0)) || matches!(self, Content::Bytes(b) if b.is_empty())
    }
    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(match self { Content::Bytes(b) => b.len() as u64, Content::File(_, left) => *left })
    }
}

#[derive(Default)]
pub struct Res {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Content,
}

impl Res {
    pub fn json(status: u16, v: Value) -> Res {
        Res { status, headers: vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())], body: v.to_string().into() }
    }
    pub fn error(status: u16, message: &str) -> Res {
        Res::json(status, serde_json::json!({ "error": message }))
    }
    pub fn with(mut self, name: &'static str, value: String) -> Res {
        self.headers.push((name, value));
        self
    }
}
