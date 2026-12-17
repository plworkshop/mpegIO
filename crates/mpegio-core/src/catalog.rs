//! Format catalog: which inputs each media kind accepts and which targets it can be
//! converted to. The data lives in `data/formats.json`, shared with the UI.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::MediaKind;

const FORMATS_JSON: &str = include_str!("../data/formats.json");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Quality {
    pub id: String,
    pub label: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub id: String,
    pub label: String,
    /// Output file extension, without the dot.
    pub ext: String,
    pub hint: String,
    /// Shown directly in the format graph; non-primary targets sit under "More".
    pub primary: bool,
    pub qualities: Vec<Quality>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KindCatalog {
    /// Accepted input extensions, lowercase, without the dot.
    pub inputs: Vec<String>,
    pub targets: Vec<Target>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Catalog {
    pub image: KindCatalog,
    pub video: KindCatalog,
    pub audio: KindCatalog,
}

impl Catalog {
    /// The built-in catalog. The embedded JSON is validated by this module's tests,
    /// so parsing cannot fail in a build that passed CI.
    pub fn get() -> &'static Catalog {
        static CATALOG: OnceLock<Catalog> = OnceLock::new();
        CATALOG.get_or_init(|| {
            #[allow(clippy::expect_used)]
            serde_json::from_str(FORMATS_JSON).expect("embedded formats.json is valid")
        })
    }

    pub fn kind(&self, kind: MediaKind) -> &KindCatalog {
        match kind {
            MediaKind::Image => &self.image,
            MediaKind::Video => &self.video,
            MediaKind::Audio => &self.audio,
        }
    }

    pub fn kind_for_extension(&self, ext: &str) -> Option<MediaKind> {
        let ext = ext.to_ascii_lowercase();
        MediaKind::ALL
            .into_iter()
            .find(|&kind| self.kind(kind).inputs.contains(&ext))
    }

    pub fn target(&self, kind: MediaKind, id: &str) -> Option<&Target> {
        self.kind(kind).targets.iter().find(|t| t.id == id)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    fn is_clean_token(s: &str) -> bool {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    }

    #[test]
    fn embedded_catalog_parses() {
        let parsed: Catalog = serde_json::from_str(FORMATS_JSON).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(&parsed, Catalog::get());
    }

    #[test]
    fn inputs_are_clean_and_never_shared_between_kinds() {
        let mut seen = HashSet::new();
        for kind in MediaKind::ALL {
            for input in &Catalog::get().kind(kind).inputs {
                assert!(is_clean_token(input), "{kind:?} input {input:?} is not a clean token");
                assert!(seen.insert(input.clone()), "input {input:?} belongs to two kinds");
            }
        }
    }

    #[test]
    fn targets_are_well_formed() {
        for kind in MediaKind::ALL {
            let targets = &Catalog::get().kind(kind).targets;
            assert!(targets.iter().any(|t| t.primary), "{kind:?} has no primary target");

            let mut ids = HashSet::new();
            for t in targets {
                assert!(ids.insert(&t.id), "{kind:?} target id {:?} is duplicated", t.id);
                assert!(is_clean_token(&t.id) && is_clean_token(&t.ext), "{kind:?} target {:?}", t.id);
                assert!(!t.label.is_empty() && !t.hint.is_empty());
                assert!(!t.qualities.is_empty(), "{kind:?}/{} has no qualities", t.id);

                let mut quality_ids = HashSet::new();
                for q in &t.qualities {
                    assert!(is_clean_token(&q.id), "{kind:?}/{} quality {:?}", t.id, q.id);
                    assert!(quality_ids.insert(&q.id), "{kind:?}/{} quality {:?} duplicated", t.id, q.id);
                }
            }
        }
    }

    #[test]
    fn looks_up_targets() {
        let catalog = Catalog::get();
        assert_eq!(catalog.target(MediaKind::Image, "webp").map(|t| t.ext.as_str()), Some("webp"));
        assert!(catalog.target(MediaKind::Audio, "webp").is_none());
    }
}
