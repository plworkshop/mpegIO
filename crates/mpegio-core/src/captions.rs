//! Caption files (SubRip `.srt`, WebVTT `.vtt`) read into timed lines, for the video
//! editor's text track. Formatting tags are dropped; only the words and times are kept.

use serde::Serialize;

/// Most cues read from one file.
pub const MAX_CUES: usize = 500;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// `00:01:02,500` / `01:02.500` / `00:01:02.5` → seconds.
fn timestamp(s: &str) -> Option<f64> {
    let s = s.trim().replace(',', ".");
    let mut total = 0.0;
    let parts: Vec<&str> = s.split(':').collect();
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    for p in parts {
        let v: f64 = p.parse().ok()?;
        if !v.is_finite() || v < 0.0 {
            return None;
        }
        total = total * 60.0 + v;
    }
    Some(total)
}

/// Removes `<i>`, `<b>`, `<c.x>`, `{\an8}` and similar markup.
fn plain(line: &str) -> String {
    let mut out = String::new();
    let mut depth_angle = false;
    let mut depth_brace = false;
    for ch in line.chars() {
        match ch {
            '<' => depth_angle = true,
            '>' if depth_angle => depth_angle = false,
            '{' => depth_brace = true,
            '}' if depth_brace => depth_brace = false,
            _ if !depth_angle && !depth_brace => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_owned()
}

/// Reads SRT or WebVTT text. Unreadable blocks are skipped; at most [`MAX_CUES`].
pub fn parse(text: &str) -> Vec<Cue> {
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut cues = Vec::new();
    for block in text.split("\n\n") {
        let mut lines = block.lines().map(str::trim_end).skip_while(|l| l.trim().is_empty());
        let mut first = lines.next();
        // SRT: a number line first; WebVTT: an optional cue id.
        if first.is_some_and(|l| !l.contains("-->")) {
            first = lines.next();
        }
        let Some(timing) = first.filter(|l| l.contains("-->")) else { continue };
        let Some((a, b)) = timing.split_once("-->") else { continue };
        // WebVTT puts settings after the end time ("00:01.000 --> 00:02.000 align:start").
        let b = b.split_whitespace().next().unwrap_or("");
        let (Some(start), Some(end)) = (timestamp(a), timestamp(b)) else { continue };
        let words: Vec<String> = lines.map(plain).filter(|l| !l.is_empty()).collect();
        if end > start && !words.is_empty() {
            let text: String = words.join("\n").chars().take(300).collect();
            cues.push(Cue { start, end, text });
        }
        if cues.len() >= MAX_CUES {
            break;
        }
    }
    cues
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_srt_and_vtt() {
        let srt = "1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> there\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n{\\an8}Second\r\nline two\r\n";
        let cues = parse(srt);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0], Cue { start: 1.0, end: 2.5, text: "Hello there".into() });
        assert_eq!(cues[1].text, "Second\nline two");

        let vtt = "WEBVTT\n\nintro\n00:01.000 --> 00:02.000 align:start\nHi\n\n00:00:05.000 --> 00:00:04.000\nbackwards\n";
        let cues = parse(vtt);
        assert_eq!(cues, vec![Cue { start: 1.0, end: 2.0, text: "Hi".into() }]);

        assert!(parse("nonsense\n\n--> -->\n").is_empty());
    }
}
