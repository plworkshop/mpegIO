use serde::{Deserialize, Serialize};

use crate::Catalog;

/// The three families of media mpegIO works with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Video,
    Audio,
}

impl MediaKind {
    pub const ALL: [MediaKind; 3] = [MediaKind::Image, MediaKind::Video, MediaKind::Audio];

    /// Classifies a file extension (without the dot, any case).
    ///
    /// This is the instant first pass; real probing of the file contents happens later
    /// and has the final word.
    pub fn from_extension(ext: &str) -> Option<Self> {
        Catalog::get().kind_for_extension(ext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_common_extensions_case_insensitively() {
        assert_eq!(MediaKind::from_extension("JPG"), Some(MediaKind::Image));
        assert_eq!(MediaKind::from_extension("heic"), Some(MediaKind::Image));
        assert_eq!(MediaKind::from_extension("Mov"), Some(MediaKind::Video));
        assert_eq!(MediaKind::from_extension("flac"), Some(MediaKind::Audio));
    }

    #[test]
    fn rejects_unknown_and_malformed_extensions() {
        assert_eq!(MediaKind::from_extension("exe"), None);
        assert_eq!(MediaKind::from_extension(""), None);
        assert_eq!(MediaKind::from_extension(".jpg"), None);
    }
}
