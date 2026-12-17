//! Updates: signed releases from GitHub, checked at most once a day (or on request), and
//! installed only when the user agrees.
//!
//! The check downloads one small `latest.json` from the repository's latest release; GitHub
//! sees the request, nothing else is sent. Every installer is verified against the public key
//! in `tauri.conf.json` (minisign) before it runs, so a tampered download is refused.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_updater::UpdaterExt;

use crate::{AppState, lock};

/// GitHub repository (`owner/name`) whose releases carry updates (`latest.json`, signed).
/// `None` would turn checks off.
const REPOSITORY: Option<&str> = Some("plworkshop/mpegIO");
/// Automatic checks at most this often.
const EVERY: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum UpdateStatus {
    /// Updates aren't set up in this build (no repository yet).
    Unconfigured,
    /// An automatic check was skipped (turned off, or checked recently).
    Skipped,
    UpToDate { current: String },
    Available { current: String, version: String, notes: Option<String> },
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn endpoint(repo: &str) -> Option<Url> {
    // owner/name only: letters, digits, - _ . (no path tricks).
    let ok = repo.split('/').count() == 2
        && repo.split('/').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)));
    ok.then(|| format!("https://github.com/{repo}/releases/latest/download/latest.json")).and_then(|u| Url::parse(&u).ok())
}

/// Looks for a newer version. `manual` (the Settings button) always checks; otherwise only
/// when automatic checks are on and the last one was over a day ago.
#[tauri::command]
pub async fn check_update(app: AppHandle, manual: bool) -> Result<UpdateStatus, String> {
    let Some(url) = REPOSITORY.and_then(endpoint) else { return Ok(UpdateStatus::Unconfigured) };
    let state = app.state::<AppState>();
    {
        let mut s = lock(&state.settings);
        if !manual && (!s.check_updates || now().saturating_sub(s.last_update_check) < EVERY.as_secs()) {
            return Ok(UpdateStatus::Skipped);
        }
        s.last_update_check = now();
    }
    state.save_settings();

    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let current = app.package_info().version.to_string();
    match updater.check().await.map_err(|e| format!("Couldn't check for updates: {e}"))? {
        Some(update) => {
            let status = UpdateStatus::Available { current, version: update.version.clone(), notes: update.body.clone() };
            *lock(&state.pending_update) = Some(update);
            Ok(status)
        }
        None => Ok(UpdateStatus::UpToDate { current }),
    }
}

/// Downloads the update found by the last check, verifies its signature and installs it;
/// the app then restarts into the new version.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let update = lock(&app.state::<AppState>().pending_update).take().ok_or("No update is waiting — check again")?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| format!("The update couldn't be installed: {e}"))?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_only_from_a_plain_owner_and_name() {
        assert_eq!(
            endpoint("pl-design/mpegIO").map(|u| u.to_string()),
            Some("https://github.com/pl-design/mpegIO/releases/latest/download/latest.json".to_owned())
        );
        for bad in ["", "mpegIO", "a/b/c", "../x/y", "a/b?c", "a b/c", "evil.com/x@y"] {
            assert!(endpoint(bad).is_none(), "{bad}");
        }
    }
}
