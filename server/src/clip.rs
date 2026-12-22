//! Clips: a short video of the throw, sent by the capture program after the lineup itself. Anyone with an app
//! key can send anything here, so what is stored has to be a short H.264 MP4 without sound.
use crate::js::{Fail, refuse};

pub const FILE: &str = "clip.mp4";
pub const MAX_BYTES: usize = 60 << 20;
/// The program gives up after 20 seconds without a throw (30 before v24), and stops a second after one.
const MAX_SECONDS: f64 = 35.0;

/// The boxes an MP4 (or a box in it) is made of: name and content. None when the sizes don't add up.
fn boxes(mut b: &[u8]) -> Option<Vec<([u8; 4], &[u8])>> {
    let mut out = vec![];
    while !b.is_empty() {
        let name = b.get(4..8)?.try_into().ok()?;
        let (head, size) = match u32::from_be_bytes(b[..4].try_into().ok()?) {
            0 => (8, b.len()), // up to the end
            1 => (16, usize::try_from(u64::from_be_bytes(b.get(8..16)?.try_into().ok()?)).ok()?),
            n => (8, n as usize),
        };
        out.push((name, b.get(head..size)?));
        b = &b[size..];
    }
    Some(out)
}

fn find<'a>(b: &'a [u8], path: &[&[u8; 4]]) -> Option<&'a [u8]> {
    path.iter().try_fold(b, |b, name| boxes(b)?.into_iter().find(|(n, _)| n == *name).map(|(_, b)| b))
}

/// The length in seconds, or None when it isn't a video we take.
fn seconds(file: &[u8]) -> Option<f64> {
    let all = boxes(file)?;
    if all.first()?.0 != *b"ftyp" {
        return None;
    }
    let moov = all.iter().find(|(n, _)| n == b"moov")?.1;
    let tracks: Vec<_> = boxes(moov)?.into_iter().filter(|(n, _)| n == b"trak").collect();
    let [(_, track)] = tracks[..] else { return None };
    if find(track, &[b"mdia", b"hdlr"])?.get(8..12)? != b"vide" {
        return None;
    }
    let kind = find(track, &[b"mdia", b"minf", b"stbl", b"stsd"])?.get(12..16)?;
    if kind != b"avc1" && kind != b"avc3" {
        return None;
    }
    let head = find(moov, &[b"mvhd"])?;
    let u32_at = |at: usize| Some(u32::from_be_bytes(head.get(at..at + 4)?.try_into().ok()?) as f64);
    let (scale, length) = if *head.first()? == 1 { (u32_at(20)?, u32_at(24)? * 4294967296.0 + u32_at(28)?) } else { (u32_at(12)?, u32_at(16)?) };
    (scale > 0.0 && length > 0.0).then_some(length / scale)
}

pub fn check(file: &[u8]) -> Result<(), Fail> {
    match seconds(file) {
        None => Err(refuse(400, "not a video this server takes")),
        Some(s) if s > MAX_SECONDS => Err(refuse(400, "the video is too long")),
        Some(_) => Ok(()),
    }
}
