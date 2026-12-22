//! Social-network crop presets. Data lives in `data/social-presets.json`, shared with the UI.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::edit::CropRect;

const PRESETS_JSON: &str = include_str!("../data/social-presets.json");

/// Largest edge a preset may declare; guards against typos in the data file.
pub const MAX_PRESET_EDGE: u32 = 8192;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preset {
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// What the app's own interface leaves free of a vertical video (see `SafeZone`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<SafeZone>,
}

/// Margins, in the preset's pixels, that the app covers with its buttons and caption. A guide
/// for placing text; it never changes the picture. The networks publish these for ads only:
/// TikTok's and YouTube's are measured from their official templates, Instagram's and
/// Facebook's are Meta's 14 / 35 / 6 % (the Reels button corner is measured by practitioners).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SafeZone {
    pub top: u32,
    pub right: u32,
    pub bottom: u32,
    pub left: u32,
    /// Block of buttons in the bottom-right corner of the frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corner: Option<SafeCorner>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SafeCorner {
    pub width: u32,
    pub height: u32,
}

impl Preset {
    pub fn aspect_ratio(&self) -> f64 {
        f64::from(self.width) / f64::from(self.height)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Platform {
    pub id: String,
    pub name: String,
    pub presets: Vec<Preset>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SocialPresets {
    pub platforms: Vec<Platform>,
}

impl SocialPresets {
    /// The built-in presets; the embedded JSON is validated by this module's tests.
    pub fn get() -> &'static SocialPresets {
        static PRESETS: OnceLock<SocialPresets> = OnceLock::new();
        PRESETS.get_or_init(|| {
            #[allow(clippy::expect_used)]
            serde_json::from_str(PRESETS_JSON).expect("embedded social-presets.json is valid")
        })
    }

    pub fn find(&self, platform: &str, preset: &str) -> Option<&Preset> {
        self.platforms
            .iter()
            .find(|p| p.id == platform)?
            .presets
            .iter()
            .find(|p| p.id == preset)
    }
}

/// The largest centered crop of a `width`×`height` picture with aspect ratio `aspect`
/// (width / height), normalized to 0..1 — what choosing a preset does in the studios.
pub fn centered_crop(width: u32, height: u32, aspect: f64) -> CropRect {
    let source = f64::from(width.max(1)) / f64::from(height.max(1));
    let (w, h) = if aspect > source { (1.0, source / aspect) } else { (aspect / source, 1.0) };
    #[allow(clippy::cast_possible_truncation)]
    CropRect { x: ((1.0 - w) / 2.0) as f32, y: ((1.0 - h) / 2.0) as f32, width: w as f32, height: h as f32 }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    #[test]
    fn centered_crop_keeps_the_aspect() {
        let wide = super::centered_crop(1920, 1080, 1.0);
        assert!((wide.width - 1080.0 / 1920.0).abs() < 1e-6 && (wide.height - 1.0).abs() < 1e-6);
        assert!((wide.x - (1.0 - wide.width) / 2.0).abs() < 1e-6 && wide.y == 0.0);
        let tall = super::centered_crop(1080, 1920, 16.0 / 9.0);
        assert!((tall.width - 1.0).abs() < 1e-6);
        assert!((tall.height * 1920.0 / 1080.0 - 9.0 / 16.0).abs() < 1e-5);
        assert!(tall.is_valid() && wide.is_valid());
    }

    use super::*;

    #[test]
    fn embedded_presets_parse() {
        let parsed: SocialPresets = serde_json::from_str(PRESETS_JSON).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(&parsed, SocialPresets::get());
    }

    #[test]
    fn presets_are_well_formed() {
        let mut platform_ids = HashSet::new();
        for platform in &SocialPresets::get().platforms {
            assert!(platform_ids.insert(&platform.id), "platform {:?} duplicated", platform.id);
            assert!(!platform.presets.is_empty());

            let mut preset_ids = HashSet::new();
            for p in &platform.presets {
                assert!(preset_ids.insert(&p.id), "{}/{} duplicated", platform.id, p.id);
                assert!((1..=MAX_PRESET_EDGE).contains(&p.width), "{}/{} width", platform.id, p.id);
                assert!((1..=MAX_PRESET_EDGE).contains(&p.height), "{}/{} height", platform.id, p.id);
                if let Some(s) = &p.safe {
                    assert!(s.left + s.right < p.width && s.top + s.bottom < p.height, "{}/{} safe zone", platform.id, p.id);
                    // The corner cuts into the zone, but leaves some of it on every side.
                    assert!(
                        s.corner.as_ref().is_none_or(|c| c.width > s.right && c.height > s.bottom && c.width + s.left < p.width && c.height + s.top < p.height),
                        "{}/{} safe corner",
                        platform.id,
                        p.id
                    );
                }
            }
        }
    }

    #[test]
    fn finds_presets_and_computes_aspect() {
        let story = SocialPresets::get().find("instagram", "story");
        let ratio = story.map(Preset::aspect_ratio).unwrap_or_default();
        assert!((ratio - 9.0 / 16.0).abs() < 1e-9);
        assert!(SocialPresets::get().find("instagram", "nope").is_none());
    }
}
