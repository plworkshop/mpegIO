/// App commands. Declaring them makes each one deny-by-default: it must be granted
/// explicitly in `capabilities/*.json` (e.g. "allow-pick-files").
const COMMANDS: &[&str] = &[
    "pick_files",
    "engine_status",
    "convert",
    "take_launch_files",
    "image_preview",
    "file_thumbnail",
    "get_settings",
    "update_settings",
    "export_edits",
    "cancel_job",
    "reveal_output",
    "copy_outputs",
    "choose_output_dir",
    "use_source_folder",
    "crash_reports",
    "clear_crash_reports",
    "open_crash_folder",
    "report_ui_error",
    "video_filmstrip",
    "video_proxy",
    "export_video",
    "add_media",
    "audio_peaks",
    "save_project",
    "open_project",
    "take_launch_project",
    "open_launch_project",
    "check_update",
    "install_update",
    "grab_frame",
    "use_output",
    "recent_projects",
    "open_recent",
    "forget_recent",
    "save_session",
    "session_summary",
    "restore_session",
    "discard_session",
    "add_text_image",
    "pick_captions",
    "save_recording",
    "open_recordings",
    "open_link",
];

fn main() {
    // The .ico is embedded into the exe as a Windows resource; re-run when it changes
    // so a new app icon actually lands in the binary.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let attributes = tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS));
    if let Err(err) = tauri_build::try_build(attributes) {
        panic!("tauri-build failed: {err:#}");
    }
}
