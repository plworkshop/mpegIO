use std::io;
use std::path::PathBuf;

/// Errors from the media engine. Messages are written for end users.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("FFmpeg could not be started: {0}")]
    Spawn(#[source] io::Error),

    #[error("{0}")]
    Io(#[from] io::Error),

    #[error("Took too long and was stopped")]
    Timeout,

    #[error("Can't read this file: {0}")]
    Probe(String),

    #[error("{0}")]
    Unsupported(String),

    #[error("Conversion failed: {0}")]
    Ffmpeg(String),

    #[error("Couldn't save the image: {0}")]
    Encode(String),

    #[error("A file with this name already exists: {}", .0.display())]
    OutputExists(PathBuf),

    #[error("Something went wrong with this file (internal error)")]
    Internal,

    #[error("Cancelled")]
    Cancelled,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
