//! mpegIO core engine.
//!
//! Everything the app can do lives here, independent of any UI, so the desktop app,
//! a future CLI and a future MCP server (AI agents) share one implementation.

#![forbid(unsafe_code)]

pub mod captions;
pub mod catalog;
pub mod convert;
pub mod edit;
pub mod error;
pub mod exif;
pub mod ffmpeg;
pub mod inspect;
pub mod media;
pub mod output;
pub mod photo;
pub mod presets;

pub use catalog::{Catalog, KindCatalog, Quality, Target};
pub use convert::{Converter, JobEvent, JobId, JobSpec, Submitted, WORKER_THREAD_PREFIX};
pub use edit::{ColorAdjust, CropRect, Curves, EditRecipe, OutputSize};
pub use error::{Error, Result};
pub use exif::MetadataPolicy;
pub use ffmpeg::Toolchain;
pub use ffmpeg::encoders::{Backend, Encoders};
pub use ffmpeg::probe::{MediaInfo, probe};
pub use ffmpeg::video_edit::{Background, CANVAS_RADIUS, CANVAS_SCALE, Canvas, Clip, ClipKind, ClipRect, Look, Motion, Segment, VideoRecipe, look_presets};
pub use inspect::{FileEntry, InspectLimits, InspectReport, SkipReason, Skipped, inspect_paths};
pub use media::MediaKind;
pub use presets::{Platform, Preset, SocialPresets, centered_crop};
