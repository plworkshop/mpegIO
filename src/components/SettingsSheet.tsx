// Settings: where files are saved, what metadata travels with them, GPU acceleration.
// A sheet that slides in from the right; changes apply and save immediately.

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, FolderOpen, Heart, X } from "lucide-react";

import { clearCrashReports, crashReports, openCrashFolder } from "../lib/crash";
import { spring } from "../lib/motion";
import { checkUpdate, getSettings, installUpdate, isTauri, openLink, updateSettings, type UpdateStatus } from "../lib/platform";
import { applyTheme } from "../lib/theme";
import type { useConversion } from "../lib/useConversion";
import type { Backend, EngineStatus, Settings, ThemePreference } from "../lib/types";
import "./SettingsSheet.css";

const BACKEND: Record<Backend, string> = {
  nvenc: "NVIDIA NVENC",
  videotoolbox: "Apple VideoToolbox",
  qsv: "Intel Quick Sync",
  amf: "AMD AMF",
  software: "CPU",
};

export function SettingsSheet({
  open,
  onClose,
  conversion,
  engine,
}: {
  open: boolean;
  onClose: () => void;
  conversion: ReturnType<typeof useConversion>;
  engine: EngineStatus | null;
}) {
  const [settings, setSettings] = useState<Settings | null>(null);

  const [crashes, setCrashes] = useState(0);
  const [updateState, setUpdateState] = useState<UpdateStatus | "checking" | "installing" | { error: string } | null>(null);
  const checkNow = async () => {
    setUpdateState("checking");
    try {
      setUpdateState(await checkUpdate(true));
    } catch (err) {
      setUpdateState({ error: String(err) });
    }
  };

  useEffect(() => {
    if (open) getSettings().then(setSettings, () => setSettings(null));
  }, [open, conversion.folder]);

  useEffect(() => {
    if (open) crashReports().then((r) => setCrashes(r.length), () => setCrashes(0));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const change = async (c: Parameters<typeof updateSettings>[0]) => setSettings(await updateSettings(c));
  const gpu = engine?.encoders?.h264;

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="sheet-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />
          <motion.aside
            className="sheet"
            role="dialog"
            aria-label="Settings"
            initial={{ x: "105%" }}
            animate={{ x: 0 }}
            exit={{ x: "105%" }}
            transition={spring.smooth}
          >
            <header className="sheet-head">
              <h2>Settings</h2>
              <button className="icon-tool" aria-label="Close settings" onClick={onClose}>
                <X size={16} />
              </button>
            </header>

            {settings && (
              <div className="sheet-body">
                <section className="setting-group">
                  <h3>Appearance</h3>
                  <div className="segmented" role="radiogroup" aria-label="Theme">
                    {(["system", "dark", "light"] as ThemePreference[]).map((t) => (
                      <button
                        key={t}
                        role="radio"
                        aria-checked={settings.theme === t}
                        className="segment"
                        onClick={() => {
                          applyTheme(t);
                          change({ theme: t });
                        }}
                      >
                        {settings.theme === t && <motion.span layoutId="theme-pill" className="segment-pill" transition={spring.snappy} />}
                        <span className="segment-label">{t === "system" ? "System" : t === "dark" ? "Dark" : "Light"}</span>
                      </button>
                    ))}
                  </div>
                </section>

                <section className="setting-group">
                  <h3>Save converted files</h3>
                  <div className="folder-card">
                    <FolderOpen size={16} />
                    <div className="folder-text">
                      <strong>{settings.outputDirName ?? "Next to the originals"}</strong>
                      <span>{settings.outputDir ?? "Each file is saved in the folder it came from."}</span>
                    </div>
                  </div>
                  <div className="setting-actions">
                    <button className="chip" onClick={conversion.pickFolder}>
                      Choose folder
                    </button>
                    {settings.outputDir && (
                      <button className="link quiet" onClick={conversion.useOriginalFolders}>
                        Save next to originals
                      </button>
                    )}
                  </div>
                </section>

                <section className="setting-group">
                  <h3>Metadata</h3>
                  <Toggle
                    label="Keep date and camera info"
                    detail="Date taken, camera, lens and similar details are copied to the new file. Photos: JPG and PNG."
                    checked={settings.metadata.keep}
                    onChange={(keep) => change({ metadata: { ...settings.metadata, keep } })}
                  />
                  <Toggle
                    label="Remove location"
                    detail="GPS coordinates are never copied, so a shared file can’t reveal where it was made."
                    checked={!settings.metadata.keep || settings.metadata.removeLocation}
                    disabled={!settings.metadata.keep}
                    onChange={(removeLocation) => change({ metadata: { ...settings.metadata, removeLocation } })}
                  />
                </section>

                <section className="setting-group">
                  <h3>Performance</h3>
                  <Toggle
                    label="Use the graphics card for video"
                    detail={
                      gpu && gpu !== "software"
                        ? `Faster H.264 / HEVC on ${BACKEND[gpu]}. Turn off if a video comes out wrong.`
                        : "No supported graphics card found — videos are encoded on the CPU."
                    }
                    checked={settings.hardwareAcceleration}
                    onChange={(hardwareAcceleration) => change({ hardwareAcceleration })}
                  />
                </section>

                <section className="setting-group">
                  <h3>Crash reports</h3>
                  <p className="setting-note">
                    {crashes === 0
                      ? "None saved."
                      : `${crashes} saved on this computer.`}{" "}
                    Reports have no file names or paths and are never sent automatically.
                  </p>
                  <div className="setting-actions">
                    <button className="chip" onClick={() => openCrashFolder().catch(() => {})}>
                      Open folder
                    </button>
                    {crashes > 0 && (
                      <button
                        className="link quiet"
                        onClick={() => clearCrashReports().then(() => setCrashes(0), () => {})}
                      >
                        Delete all
                      </button>
                    )}
                  </div>
                </section>

                <section className="setting-group">
                  <h3>Updates</h3>
                  <Toggle
                    label="Check for updates"
                    detail="Once a day mpegIO looks for a new version. It always asks before installing."
                    checked={settings.checkUpdates}
                    onChange={(checkUpdates) => change({ checkUpdates })}
                  />
                  <div className="setting-actions">
                    <button className="chip" onClick={checkNow} disabled={!isTauri || updateState === "checking" || updateState === "installing"}>
                      {updateState === "checking" ? "Checking…" : "Check now"}
                    </button>
                    {typeof updateState === "object" && updateState && "status" in updateState && updateState.status === "available" && (
                      <button
                        className="primary-button"
                        onClick={async () => {
                          setUpdateState("installing");
                          try {
                            await installUpdate();
                          } catch (err) {
                            setUpdateState({ error: String(err) });
                          }
                        }}
                      >
                        Install {updateState.version} & restart
                      </button>
                    )}
                  </div>
                  {updateState && typeof updateState === "object" && (
                    <p className="setting-note">
                      {"error" in updateState
                        ? updateState.error
                        : updateState.status === "upToDate"
                          ? `You have the latest version (${updateState.current}).`
                          : updateState.status === "available"
                            ? `mpegIO ${updateState.version} is available — you have ${updateState.current}.`
                            : updateState.status === "unconfigured"
                              ? "Updates aren't set up in this build yet."
                              : ""}
                    </p>
                  )}
                  {updateState === "installing" && <p className="setting-note">Downloading and installing — mpegIO will restart.</p>}
                </section>

                <section className="setting-group about">
                  <h3>About</h3>
                  <div className="about-maker">
                    <div className="about-text">
                      <span className="about-by">Made by</span>
                      <button className="about-link" onClick={() => void openLink("site")} title="plworkshop.xyz">
                        pl.workshop <ArrowUpRight size={13} />
                      </button>
                    </div>
                    <button className="donate-button" onClick={() => void openLink("donate")} title="Support mpegIO on Ko-fi">
                      <Heart size={14} /> Support on Ko-fi
                    </button>
                  </div>
                  <p className="about-note">If mpegIO saves you time, a coffee helps it grow.</p>
                  <p>
                    mpegIO 0.1.0 · open source under the GNU GPL v3.
                    <br />
                    {engine?.ffmpeg ? engine.ffmpeg.replace(/ Copyright.*$/, "") : "FFmpeg not found"}
                  </p>
                </section>
              </div>
            )}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

function Toggle({
  label,
  detail,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  detail: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="setting-toggle" data-disabled={disabled}>
      <span className="setting-text">
        <span className="setting-label">{label}</span>
        <span className="setting-detail">{detail}</span>
      </span>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden>
        <span />
      </span>
    </label>
  );
}
