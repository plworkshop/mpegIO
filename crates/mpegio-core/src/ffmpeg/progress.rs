//! Parses FFmpeg's `-progress pipe:1` output (`key=value` lines).

/// Returns the completed fraction (0..=1) if `line` reports progress.
/// `duration_secs` is the input duration; without it only completion can be reported.
pub fn fraction(line: &str, duration_secs: Option<f64>) -> Option<f32> {
    let (key, value) = line.trim().split_once('=')?;
    match key {
        "progress" if value == "end" => Some(1.0),
        // Despite the name, `out_time_ms` is also in microseconds; prefer `out_time_us`.
        "out_time_us" => {
            let micros: f64 = value.parse().ok()?;
            let duration = duration_secs.filter(|d| *d > 0.0)?;
            #[allow(clippy::cast_possible_truncation)]
            let fraction = (micros / 1_000_000.0 / duration).clamp(0.0, 1.0) as f32;
            Some(fraction)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_time_based_progress() {
        assert_eq!(fraction("out_time_us=5000000", Some(10.0)), Some(0.5));
        assert_eq!(fraction("out_time_us=20000000", Some(10.0)), Some(1.0));
        assert_eq!(fraction("out_time_us=-9223372036854775807", Some(10.0)), Some(0.0));
        assert_eq!(fraction("out_time_us=N/A", Some(10.0)), None);
    }

    #[test]
    fn handles_end_unknown_duration_and_other_keys() {
        assert_eq!(fraction("progress=end", None), Some(1.0));
        assert_eq!(fraction("progress=continue", Some(1.0)), None);
        assert_eq!(fraction("out_time_us=100", None), None);
        assert_eq!(fraction("frame=12", Some(1.0)), None);
        assert_eq!(fraction("garbage", Some(1.0)), None);
    }
}
