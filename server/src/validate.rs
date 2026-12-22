//! What a lineup sent to the capture API may contain. Everyone with an app key can send anything here, so
//! only known fields with the right kind of value are kept; a wrong value refuses the lineup (400).
use crate::js::{self, Fail, refuse};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

pub const SIDES: &[&str] = &["T", "CT"];
pub const NADE_TYPES: &[&str] = &["smoke", "flash", "molotov", "incendiary", "he", "decoy"];
pub const THROW_KINDS: &[&str] = &["regular", "crouch", "walk", "run", "jump", "crouchjump", "walkjump", "runjump"];
pub const CLICKS: &[&str] = &["left", "right", "both"];

// Pasted into the CS2 console by whoever copies them: one command each, nothing chained on.
static SETPOS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^setpos( -?[0-9.]+){3};setang( -?[0-9.]+){3}$").unwrap());
static THROW_CMD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^sv_throw_[A-Za-z0-9_]+( [A-Za-z0-9_.+-]+)+$").unwrap());

pub fn one_of(list: &[&str], v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| list.contains(&s))
}

enum Check {
    OneOf(&'static [&'static str]),
    Text(usize),
    Matching(&'static LazyLock<Regex>, usize),
    Date,
    Number,
    /// Between 0 and this many.
    Seconds(f64),
    /// The fields, and how many of the first ones are required.
    Object(&'static [(&'static str, Check)], usize),
}
use Check::*;

const POINT: Check = Object(&[("x", Number), ("y", Number), ("z", Number)], 2);
const LINEUP: Check = Object(
    &[
        ("title", Text(120)),
        ("side", OneOf(SIDES)),
        ("type", OneOf(NADE_TYPES)),
        ("throw", OneOf(THROW_KINDS)),
        ("click", OneOf(CLICKS)),
        ("from", POINT),
        ("to", POINT),
        ("angle", Object(&[("pitch", Number), ("yaw", Number)], 2)),
        ("setpos", Matching(&SETPOS, 200)),
        ("throwCmd", Matching(&THROW_CMD, 400)),
        ("airTime", Seconds(60.0)),
        ("captured", Date),
        ("game", Object(&[("version", Text(40)), ("build", Text(40)), ("date", Text(40))], 0)),
    ],
    2,
);

fn is_date(s: &str) -> bool {
    js::date_ms(s).is_some() || s.parse::<jiff::civil::DateTime>().is_ok() || s.parse::<jiff::civil::Date>().is_ok()
}

fn check(c: &Check, v: &Value, field: &str) -> Result<Value, Fail> {
    let s = v.as_str();
    let short = |max: usize| s.filter(|s| js::len(s) <= max);
    let ok = match c {
        OneOf(list) => one_of(list, Some(v)),
        Text(max) => short(*max).is_some(),
        Matching(re, max) => short(*max).is_some_and(|s| re.is_match(s)),
        Date => short(40).is_some_and(is_date),
        Number => v.is_number(),
        Seconds(max) => v.as_f64().is_some_and(|n| (0.0..=*max).contains(&n)),
        Object(fields, required) => {
            if let Value::Object(o) = v {
                let mut out = Map::new();
                for (i, (k, c)) in fields.iter().enumerate() {
                    let name = if field.is_empty() { k.to_string() } else { format!("{field}.{k}") };
                    match o.get(*k) {
                        Some(v) if !v.is_null() => { out.insert(k.to_string(), check(c, v, &name)?); }
                        _ if i < *required => return Err(bad(&name)),
                        _ => {}
                    }
                }
                return Ok(Value::Object(out));
            }
            false
        }
    };
    if ok { Ok(v.clone()) } else { Err(bad(field)) }
}

fn bad(field: &str) -> Fail {
    refuse(400, format!("bad value for \"{field}\""))
}

/// The lineup with only known, checked fields.
pub fn clean_lineup(data: &Value) -> Result<Map<String, Value>, Fail> {
    match check(&LINEUP, data, "")? {
        Value::Object(o) => Ok(o),
        _ => Err(bad("")),
    }
}
