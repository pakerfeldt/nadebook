//! Small helpers that treat JSON the way the site and the capture program expect.
use serde_json::{Map, Number, Value};

/// What went wrong. With a status it is told to the client; without one it is a 500 and logged.
#[derive(Debug)]
pub struct Fail {
    pub status: Option<u16>,
    pub message: String,
}
pub fn refuse(status: u16, message: impl Into<String>) -> Fail {
    Fail { status: Some(status), message: message.into() }
}
impl From<std::io::Error> for Fail {
    fn from(e: std::io::Error) -> Self {
        Fail { status: None, message: e.to_string() }
    }
}
impl From<serde_json::Error> for Fail {
    fn from(e: serde_json::Error) -> Self {
        Fail { status: None, message: e.to_string() }
    }
}

/// Parses JSON somebody sent. Checked first: a few MB of "[0,0,0,..." would take gigabytes once parsed.
pub fn parse_sent(bytes: &[u8]) -> Result<Value, Fail> {
    const MAX_PARTS: usize = 5000; // values; everything we take has less than a hundred
    let (mut parts, mut in_text, mut escaped) = (0, false, false);
    for b in bytes {
        match b {
            _ if escaped => escaped = false,
            b'\\' if in_text => escaped = true,
            b'"' => in_text = !in_text,
            b',' | b'[' | b'{' if !in_text => parts += 1,
            _ => {}
        }
    }
    if parts > MAX_PARTS {
        return Err(refuse(400, "too much JSON"));
    }
    parse(bytes).map_err(|_| refuse(400, "expected JSON"))
}

/// Parses JSON. Whole numbers written as "126.0" (PowerShell does) become 126.
pub fn parse(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    let mut v = serde_json::from_slice(bytes)?;
    whole_numbers(&mut v);
    Ok(v)
}

fn whole_numbers(v: &mut Value) {
    match v {
        Value::Number(n) => {
            if let Some(f) = n.as_f64().filter(|f| n.is_f64() && f.fract() == 0.0 && f.abs() < 9e15) {
                *n = Number::from(f as i64);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(whole_numbers),
        Value::Object(o) => o.values_mut().for_each(whole_numbers),
        _ => {}
    }
}

/// A value as text; missing and null are empty.
pub fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// Not missing, null, false, 0 or "".
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

/// Trims spaces of every kind, including the byte order mark.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Length as browsers count it (UTF-16 units).
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The first `max` UTF-16 units, never half a character.
pub fn cut(s: &str, max: usize) -> String {
    let mut n = 0;
    s.chars().take_while(|c| { n += c.len_utf16(); n <= max }).collect()
}

/// "2026-12-22T08:31:19.756Z"
pub fn now() -> String {
    in_seconds(0)
}
/// So many seconds from now, written the same way.
pub fn in_seconds(s: i64) -> String {
    format!("{:.3}", jiff::Timestamp::now() + jiff::SignedDuration::from_secs(s))
}
pub fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}
/// A time in milliseconds since 1970, written the same way.
pub fn date(ms: i64) -> String {
    format!("{:.3}", jiff::Timestamp::from_millisecond(ms).unwrap_or_default())
}
/// Milliseconds since 1970, or None when it isn't a date.
pub fn date_ms(s: &str) -> Option<i64> {
    s.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond())
}

/// Letters, digits, "_" and "-" only: safe as a file name.
pub fn safe(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Writes a JSON file in one step, so nobody ever reads half of it.
pub fn write_json(file: &std::path::Path, v: &Value) -> std::io::Result<()> {
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v)? + "\n")?;
    std::fs::rename(tmp, file)
}

pub fn read_object(file: &std::path::Path) -> Result<Map<String, Value>, Fail> {
    match parse(&std::fs::read(file)?)? {
        Value::Object(o) => Ok(o),
        _ => Err(Fail { status: None, message: format!("{} is not a JSON object", file.display()) }),
    }
}

/// One line, whatever is in it: a name or title must not be able to fake lines or control the terminal.
pub fn one_line(m: impl std::fmt::Display) -> String {
    let hidden = |c: char| c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    m.to_string().chars().map(|c| if hidden(c) { '\u{fffd}' } else { c }).collect()
}
pub fn log(m: impl std::fmt::Display) {
    println!("{} {}", now(), one_line(m));
}

/// Locks even when another thread panicked while holding it.
pub fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Lets only so many threads do something heavy at the same time.
pub struct Slots(std::sync::Mutex<usize>, std::sync::Condvar);
impl Slots {
    pub const fn new(n: usize) -> Self {
        Slots(std::sync::Mutex::new(n), std::sync::Condvar::new())
    }
    pub fn run<T>(&self, f: impl FnOnce() -> T) -> T {
        struct Back<'a>(&'a Slots);
        impl Drop for Back<'_> {
            fn drop(&mut self) {
                *lock(&self.0.0) += 1;
                self.0.1.notify_one();
            }
        }
        let mut free = lock(&self.0);
        while *free == 0 {
            free = self.1.wait(free).unwrap_or_else(|e| e.into_inner());
        }
        *free -= 1;
        drop(free);
        let _back = Back(self);
        f()
    }
}
