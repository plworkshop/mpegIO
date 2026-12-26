// App shell: title bar with tabs (home · files · one tab per open editor), drop zone →
// format graph (the drop card morphs into the graph's source node) → studios, engine status.
// Editors stay open while you look at other tabs, until you close them; several can be
// open at once, and they hand work to each other (a video's frame to the photo editor,
// its sound to the audio editor and back).

import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { ChevronRight, Film, Heart, History, Image as ImageIcon, Keyboard, Minus, Music2, Settings2, Square, X } from "lucide-react";

import { AsciiButterfly } from "./components/AsciiButterfly";
import { DropZone } from "./components/DropZone";
import { FormatGraph } from "./components/FormatGraph";
import { SettingsSheet } from "./components/SettingsSheet";
import { CrashNotice } from "./components/CrashNotice";
import { UpdateNotice } from "./components/UpdateNotice";
import { DonateNotice } from "./components/DonateNotice";
import { StatusBar } from "./components/StatusBar";
import { applyTheme } from "./lib/theme";
import { ShortcutsSheet, Tip, typing } from "./components/Shortcuts";
import type { StudioApi } from "./components/studio/VideoStudio";
// The studios load when first opened, so the start screen stays light and quick.
const ImageStudio = lazy(() => import("./components/studio/ImageStudio").then((m) => ({ default: m.ImageStudio })));
const VideoStudio = lazy(() => import("./components/studio/VideoStudio").then((m) => ({ default: m.VideoStudio })));
import { useConversion } from "./lib/useConversion";
import {
  appWindow,
  engineStatus,
  getSettings,
  isMac,
  isTauri,
  openLink,
  openProject,
  pickFiles,
  subscribeToDrops,
  openLaunchProject,
  subscribeToLaunchProjects,
  discardSession,
  forgetRecent,
  openRecent,
  recentProjects,
  restoreSession,
  saveSession,
  sessionSummary,
  type OpenedProject,
  type RecentProject,
  type SessionEditor,
  shortcut,
} from "./lib/platform";
import { ConfirmDialog, type Confirm } from "./components/ConfirmDialog";
import type { EngineStatus, FileEntry, InspectReport, MediaKind } from "./lib/types";
import "./App.css";

const NOUN: Record<MediaKind, [string, string]> = {
  image: ["image", "images"],
  video: ["video", "videos"],
  audio: ["audio file", "audio files"],
};

/** "3 images" / "2 videos, 1 image". */
function describe(files: FileEntry[]): string {
  return (["video", "image", "audio"] as MediaKind[])
    .map((k) => [k, files.filter((f) => f.kind === k).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${NOUN[k][n === 1 ? 0 : 1]}`)
    .join(", ");
}

const stem = (name: string) => name.replace(/\.[^.]+$/, "");

type View = "home" | "graph" | "studio";

interface Tab {
  key: string;
  label: string;
  active: boolean;
  onClick: () => void;
  /** An editor's tab (shows what it edits, can be closed). */
  kind?: MediaKind;
  /** Unsaved changes. */
  dirty?: boolean;
  title?: string;
  onClose?: () => void;
}

const KIND_ICON = { video: Film, audio: Music2, image: ImageIcon } as const;

function TitleBar({
  tabs,
  onSettings,
  onShortcuts,
  onClose,
  settingsOpen,
}: {
  tabs: Tab[];
  onSettings: () => void;
  onShortcuts: () => void;
  onClose: () => void;
  settingsOpen: boolean;
}) {
  return (
    <header className="titlebar" data-tauri-drag-region>
      <nav className="crumbs" aria-label="Location">
        {tabs.map((t, i) => {
          const Icon = t.kind ? KIND_ICON[t.kind] : null;
          // Editors sit side by side; the chevron leads from home to files to the first editor.
          const sep = i > 0 && !(t.kind && tabs[i - 1].kind);
          return (
            <span key={t.key} className="crumb" data-active={t.active || undefined} data-editor={t.kind ? "" : undefined}>
              {sep && <ChevronRight className="crumb-sep" size={13} aria-hidden />}
              {i === 0 ? (
                <button className="wordmark" onClick={t.onClick} disabled={t.active} title={t.active ? undefined : "Home"}>
                  <LogoMark />
                  <span className="wordmark-text">
                    mpeg<span>IO</span>
                  </span>
                </button>
              ) : (
                <span className="crumb-tab" data-closable={Boolean(t.onClose) || undefined}>
                  <button className="crumb-button" onClick={t.onClick} aria-current={t.active ? "page" : undefined} title={t.title}>
                    {Icon && <Icon className="crumb-icon" size={13} aria-hidden />}
                    <span className="crumb-label">{t.label}</span>
                    {t.dirty && <span className="crumb-dirty" title="Unsaved changes" aria-label="unsaved changes" />}
                  </button>
                  {t.onClose && (
                    <button className="crumb-close" aria-label={`Close ${t.label}`} title={shortcut("Close this editor (Ctrl+W)")} onClick={t.onClose}>
                      <X size={12} strokeWidth={2.4} />
                    </button>
                  )}
                </span>
              )}
            </span>
          );
        })}
      </nav>
      <div className="titlebar-actions">
        <button className="titlebar-button donate" aria-label="Support mpegIO on Ko-fi" title="Support mpegIO" onClick={() => void openLink("donate")}>
          <Heart size={16} />
        </button>
        <button className="titlebar-button" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={onShortcuts}>
          <Keyboard size={16} />
        </button>
        <button className="titlebar-button" aria-label="Settings" title={settingsOpen ? "Close settings" : "Settings"} aria-pressed={settingsOpen} onClick={onSettings}>
          <Settings2 size={16} />
        </button>
        {isTauri && !isMac && (
          <div className="window-controls">
            <button aria-label="Minimize" onClick={appWindow.minimize}>
              <Minus size={14} />
            </button>
            <button aria-label="Maximize" onClick={appWindow.toggleMaximize}>
              <Square size={12} />
            </button>
            <button aria-label="Close" className="close" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

/** An open editor: its files, and the project it came from (if any). */
interface Editor {
  id: number;
  files: FileEntry[];
  project?: OpenedProject;
  dirty: boolean;
  /** Tab name when it isn't the file's own (a video's frame or sound). */
  label?: string;
  /** For an audio editor opened with a video's sound: the video editor it goes back to. */
  linkedTo?: number;
}

let nextEditorId = 1;

/** Under the drop card: pick up the last session, open a project, recent projects. */
function HomeShelf({
  sessionOffer,
  onRestore,
  onDismiss,
  recent,
  onOpenProject,
  onOpenRecent,
  onForget,
}: {
  sessionOffer: string[] | null;
  onRestore: () => void;
  onDismiss: () => void;
  recent: RecentProject[];
  onOpenProject: () => void;
  onOpenRecent: (index: number) => void;
  onForget: (index: number) => void;
}) {
  const names = sessionOffer ?? [];
  const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  return (
    <div className="home-shelf">
      {sessionOffer && (
        <motion.div className="session-offer" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} role="status">
          <History size={15} className="session-icon" aria-hidden />
          <span className="session-text">
            Pick up where you left off <span className="session-names">· {shown}</span>
          </span>
          <button className="chip small session-restore" onClick={onRestore}>
            Restore
          </button>
          <button className="session-dismiss" aria-label="Start fresh" title="Start fresh (forget the last session)" onClick={onDismiss}>
            <X size={13} />
          </button>
        </motion.div>
      )}
      <div className="recent-row">
        <button className="open-project inline" onClick={onOpenProject} title={shortcut("Open a saved project (Ctrl+O)")}>
          Open a project…
        </button>
        {recent.slice(0, 5).map((r) => {
          const Icon = KIND_ICON[r.kind];
          const name = stem(r.name);
          return (
            <span key={r.index} className="recent-item">
              <button className="recent-open" onClick={() => onOpenRecent(r.index)} title={`Open ${r.name}`}>
                <Icon size={12} aria-hidden />
                <span>{name}</span>
              </button>
              <button className="recent-forget" aria-label={`Remove ${name} from recent projects`} title="Remove from this list" onClick={() => onForget(r.index)}>
                <X size={11} />
              </button>
            </span>
          );
        })}
      </div>
    </div>
  );
}

function editorLabel(ed: Editor): string {
  if (ed.project?.name) return stem(ed.project.name);
  if (ed.label) return ed.label;
  if (ed.files.length > 1) return describe(ed.files);
  return stem(ed.files[0]?.name ?? "Edit");
}

export default function App() {
  const [dragging, setDragging] = useState(false);
  const [report, setReport] = useState<InspectReport | null>(null);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [view, setView] = useState<View>("home");
  const [editors, setEditors] = useState<Editor[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  // Shared by the graph and the studios, so progress survives switching between them.
  const conversion = useConversion();

  const editorsRef = useRef(editors);
  editorsRef.current = editors;
  const viewRef = useRef({ view, activeId });
  viewRef.current = { view, activeId };

  // Each editor's save / soundtrack handle, and a stable "unsaved changes" callback.
  const apis = useRef(new Map<number, { current: StudioApi | null }>());
  const apiRefFor = (id: number) => {
    let ref = apis.current.get(id);
    if (!ref) apis.current.set(id, (ref = { current: null }));
    return ref;
  };
  const dirtyHandlers = useRef(new Map<number, (dirty: boolean) => void>());
  const onDirtyFor = (id: number) => {
    let fn = dirtyHandlers.current.get(id);
    if (!fn) {
      fn = (dirty: boolean) =>
        setEditors((eds) => (eds.some((e) => e.id === id && e.dirty !== dirty) ? eds.map((e) => (e.id === id ? { ...e, dirty } : e)) : eds));
      dirtyHandlers.current.set(id, fn);
    }
    return fn;
  };

  const show = (id: number) => {
    setActiveId(id);
    setView("studio");
  };

  const addEditor = (ed: Omit<Editor, "id" | "dirty">) => {
    const id = nextEditorId++;
    setEditors((eds) => [...eds, { ...ed, id, dirty: false }]);
    show(id);
    return id;
  };

  /** Closes editor `id` — after asking first, if it has unsaved changes. */
  const closeEditor = useCallback((id: number) => {
    const ed = editorsRef.current.find((e) => e.id === id);
    if (!ed) return;
    const close = () => {
      apis.current.delete(id);
      dirtyHandlers.current.delete(id);
      const rest = editorsRef.current.filter((e) => e.id !== id);
      setEditors(rest);
      if (viewRef.current.activeId === id) {
        const next = rest[rest.length - 1];
        setActiveId(next?.id ?? null);
        if (!next && viewRef.current.view === "studio") setView("graph");
      }
    };
    if (!ed.dirty) {
      close();
      return;
    }
    setActiveId(id);
    setView("studio");
    setConfirm({
      title: `Save changes to “${editorLabel(ed)}”?`,
      body: "This edit isn't saved as a project yet. Unsaved changes are lost.",
      actions: [
        {
          label: "Save",
          primary: true,
          run: async () => {
            if (await apis.current.get(id)?.current?.save()) close();
          },
        },
        { label: "Close without saving", danger: true, run: close },
        { label: "Cancel", run: () => {} },
      ],
    });
  }, []);

  /** New files: the files tab shows them. Open editors keep working on theirs. */
  const applyReport = useCallback((next: InspectReport) => {
    setReport(next);
    setView(next.files.length ? "graph" : "home");
  }, []);

  useEffect(() => subscribeToDrops({ onHover: setDragging, onReport: applyReport }), [applyReport]);
  useEffect(() => {
    engineStatus().then(setEngine, () => setEngine({ ffmpeg: null, encoders: null }));
    getSettings().then((s) => applyTheme(s.theme), () => applyTheme("dark"));
  }, []);

  async function browse() {
    const picked = await pickFiles();
    if (picked) applyReport(picked);
  }

  // A project opens in a tab of its own, next to anything already open.
  /** The files an editor opens for a project: a photo set keeps every photo still there. */
  const projectFiles = (opened: OpenedProject) =>
    opened.report.files[0]?.kind === "image" ? opened.files.filter((f): f is FileEntry => f !== null) : opened.report.files.slice(0, 1);
  const showProject = (opened: OpenedProject) => {
    setProjectError(null);
    addEditor({ files: projectFiles(opened), project: opened });
  };
  const showProjectRef = useRef(showProject);
  showProjectRef.current = showProject;

  const openProjectFile = useCallback(async () => {
    setProjectError(null);
    try {
      const opened = await openProject();
      if (opened) showProjectRef.current(opened);
    } catch (err) {
      setProjectError(String(err));
      setView("home");
    }
  }, []);

  // ---- recent projects ----
  const [recent, setRecent] = useState<RecentProject[]>([]);
  const refreshRecent = useCallback(() => {
    recentProjects().then(setRecent, () => setRecent([]));
  }, []);
  useEffect(() => {
    if (view === "home") refreshRecent();
  }, [view, refreshRecent]);
  const openRecentAt = async (index: number) => {
    setProjectError(null);
    try {
      showProjectRef.current(await openRecent(index));
    } catch (err) {
      setProjectError(String(err));
    }
    refreshRecent();
  };

  // ---- the last session: offered on start, then kept up to date ----
  const [sessionOffer, setSessionOffer] = useState<string[] | null>(null);
  // Nothing is saved over the last session until the user has answered the offer.
  const sessionReady = useRef(false);
  useEffect(() => {
    sessionSummary().then(
      (s) => {
        if (s?.names.length) setSessionOffer(s.names);
        else sessionReady.current = true;
      },
      () => (sessionReady.current = true),
    );
  }, []);
  const restoreLast = async () => {
    setSessionOffer(null);
    try {
      const restored = await restoreSession();
      const ids = restored.map(() => nextEditorId++);
      const opened: Editor[] = restored.map((r, i) => ({
        id: ids[i],
        files: projectFiles(r),
        project: r,
        dirty: r.dirty,
        label: r.label ?? undefined,
        linkedTo: r.linkedTo !== null ? ids[r.linkedTo] : undefined,
      }));
      if (opened.length) {
        setEditors((eds) => [...eds, ...opened]);
        show(opened[0].id);
      }
    } catch (err) {
      setProjectError(String(err));
    }
    sessionReady.current = true;
  };
  const dismissLast = () => {
    setSessionOffer(null);
    sessionReady.current = true;
    void discardSession();
  };

  const lastSaved = useRef("");
  const persistSession = useCallback(async () => {
    if (!sessionReady.current) return;
    const eds = editorsRef.current;
    const list: SessionEditor[] = [];
    const position = new Map<number, number>();
    for (const ed of eds) {
      const snap = apis.current.get(ed.id)?.current?.snapshot();
      if (!snap) continue;
      position.set(ed.id, list.length);
      list.push({ ...snap, dirty: ed.dirty, label: ed.label ?? null, linkedTo: ed.linkedTo ?? null });
    }
    // Links by position, once every editor has its place.
    list.forEach((s, i) => {
      const id = eds.find((e) => position.get(e.id) === i)?.linkedTo;
      s.linkedTo = id !== undefined ? (position.get(id) ?? null) : null;
    });
    const json = JSON.stringify(list);
    if (json === lastSaved.current) return;
    lastSaved.current = json;
    await saveSession(list).catch(() => {});
  }, []);
  useEffect(() => {
    if (!isTauri) return;
    const timer = window.setInterval(() => void persistSession(), 10_000);
    return () => window.clearInterval(timer);
  }, [persistSession]);
  // Opening or closing an editor is saved right away.
  useEffect(() => {
    const t = window.setTimeout(() => void persistSession(), 1500);
    return () => window.clearTimeout(t);
  }, [editors.length, persistSession]);
  const closeWindow = async () => {
    await persistSession();
    await appWindow.close();
  };

  // A project double-clicked in Explorer.
  useEffect(
    () =>
      subscribeToLaunchProjects(async () => {
        try {
          const opened = await openLaunchProject();
          if (opened) showProjectRef.current(opened);
        } catch (err) {
          setProjectError(String(err));
          setView("home");
        }
      }),
    [],
  );

  // ? shows every shortcut; Ctrl+O opens a project; Ctrl+W closes the editor in front.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === "?" && !typing(e)) {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
      } else if (mod && e.key.toLowerCase() === "o" && isTauri) {
        e.preventDefault();
        void openProjectFile();
      } else if (mod && e.key.toLowerCase() === "w") {
        e.preventDefault();
        const { view: v, activeId: id } = viewRef.current;
        if (v === "studio" && id !== null) closeEditor(id);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [openProjectFile, closeEditor]);

  const hasFiles = Boolean(report && report.files.length > 0);
  const notice = projectError ?? (report && !hasFiles ? "Those files aren't images, videos or audio" : undefined);

  /** From the files tab: the editor for these files (the open one, if there is). */
  const openEditor = (files: FileEntry[]) => {
    const ids = files.map((f) => f.id).join();
    const open = editors.find((e) => !e.project && !e.label && e.files.map((f) => f.id).join() === ids);
    if (open) show(open.id);
    else addEditor({ files });
  };

  // ---- editors handing work to each other ----
  const openFrame = (from: Editor) => (file: FileEntry) => addEditor({ files: [file], label: `${editorLabel(from)} · frame` });
  const openSound = (from: Editor) => (file: FileEntry) => addEditor({ files: [file], label: `${editorLabel(from)} · sound`, linkedTo: from.id });
  const useInVideo = (ed: Editor) => async (file: FileEntry) => {
    const target = ed.linkedTo;
    const api = target !== undefined ? apis.current.get(target)?.current : null;
    if (!api?.applySoundtrack || target === undefined) throw new Error("The video's editor was closed");
    await api.applySoundtrack(file);
    show(target);
  };

  const tabs: Tab[] = [{ key: "home", label: "mpegIO", active: view === "home", onClick: () => setView("home") }];
  if (hasFiles && report) tabs.push({ key: "files", label: describe(report.files), active: view === "graph", onClick: () => setView("graph") });
  for (const ed of editors) {
    const label = editorLabel(ed);
    tabs.push({
      key: `editor-${ed.id}`,
      label,
      title: ed.project ? `${label} — project` : label,
      kind: ed.files[0]?.kind,
      active: view === "studio" && activeId === ed.id,
      onClick: () => show(ed.id),
      dirty: ed.dirty,
      onClose: () => closeEditor(ed.id),
    });
  }

  const activeEditor = view === "studio" ? editors.find((e) => e.id === activeId) : undefined;
  const studioKind = activeEditor?.files[0]?.kind;
  return (
    <div className="app">
      <TitleBar tabs={tabs} onSettings={() => setSettingsOpen((o) => !o)} onShortcuts={() => setShortcutsOpen((o) => !o)} onClose={() => void closeWindow()} settingsOpen={settingsOpen} />
      <main className="stage" data-mode={view === "studio" ? "studio" : "home"}>
        <AsciiButterfly visible={view !== "studio"} />
        <LayoutGroup>
          <AnimatePresence mode="popLayout" initial={false}>
            {view === "home" || !hasFiles ? (
              <motion.div
                key="drop"
                className="screen"
                hidden={view === "studio"}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: { duration: 0.25 } }}
              >
                <DropZone
                  dragging={dragging}
                  canBrowse={isTauri}
                  notice={notice}
                  onBrowse={browse}
                  onOpenProject={isTauri ? openProjectFile : undefined}
                  shelf={
                    isTauri && (sessionOffer || recent.length) ? (
                      <HomeShelf
                        sessionOffer={sessionOffer}
                        onRestore={() => void restoreLast()}
                        onDismiss={dismissLast}
                        recent={recent}
                        onOpenProject={() => void openProjectFile()}
                        onOpenRecent={(i) => void openRecentAt(i)}
                        onForget={(i) => void forgetRecent(i).then(refreshRecent)}
                      />
                    ) : undefined
                  }
                />
              </motion.div>
            ) : (
              <motion.div
                key={report!.files.map((f) => f.id).join()}
                className="screen"
                hidden={view !== "graph"}
                // A target to come back to: switching back while it fades out must not leave it invisible.
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.18 } }}
              >
                <FormatGraph report={report!} conversion={conversion} onEdit={openEditor} />
              </motion.div>
            )}
          </AnimatePresence>
        </LayoutGroup>
        {/* Every editor stays mounted (edits, playhead, history) while other tabs are in front. */}
        {editors.map((ed) => {
          const active = view === "studio" && activeId === ed.id;
          const linked = ed.linkedTo !== undefined ? editors.find((e) => e.id === ed.linkedTo) : undefined;
          return (
            <div key={ed.id} className="screen full studio-screen" hidden={!active}>
              <Suspense fallback={<div className="studio-loading"><span className="canvas-loading" /></div>}>
                {ed.files[0]?.kind !== "image" ? (
                  <VideoStudio
                    file={ed.files[0]}
                    conversion={conversion}
                    active={active}
                    project={ed.project}
                    onDirty={onDirtyFor(ed.id)}
                    apiRef={apiRefFor(ed.id)}
                    onEditFrame={openFrame(ed)}
                    onEditSound={openSound(ed)}
                    linkedVideo={linked ? editorLabel(linked) : undefined}
                    onUseInVideo={linked ? useInVideo(ed) : undefined}
                  />
                ) : (
                  <ImageStudio
                    files={ed.files}
                    conversion={conversion}
                    active={active}
                    project={ed.project}
                    onDirty={onDirtyFor(ed.id)}
                    apiRef={apiRefFor(ed.id)}
                  />
                )}
              </Suspense>
            </div>
          );
        })}
      </main>
      <StatusBar engine={engine} conversion={conversion} report={hasFiles ? report : null} />
      <SettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} conversion={conversion} engine={engine} />
      <ConfirmDialog confirm={confirm} onDone={() => setConfirm(null)} />
      <ShortcutsSheet open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      {view === "home" && (
        <Tip key="home" id="home">
          Drop photos, videos or sounds — even a whole folder. Press <kbd>?</kbd> any time for shortcuts.
        </Tip>
      )}
      {view === "graph" && (
        <Tip key="graph" id="graph">
          Pick a format to convert everything at once — or press <kbd>E</kbd> to edit.
        </Tip>
      )}
      {view === "studio" && studioKind === "video" && editors.length === 1 && (
        <Tip key="studio" id="studio">
          <kbd>Space</kbd> plays, <kbd>S</kbd> splits, drag edges to trim, <kbd>{shortcut("Ctrl S")}</kbd> saves the project.
        </Tip>
      )}
      {view === "studio" && studioKind === "video" && editors.length > 1 && (
        <Tip key="linked" id="linked">
          Each tab is its own editor. The frame and sound buttons send this video's picture to the photo editor and its sound to
          the audio editor — <b>Use in video</b> brings the sound back.
        </Tip>
      )}
      <CrashNotice />
      <UpdateNotice />
      <DonateNotice />
    </div>
  );
}

/** The mpegIO mark: two facing brackets, input and output. */
function LogoMark() {
  return (
    <svg className="wordmark-mark" viewBox="0 0 299 235" fill="none" stroke="currentColor" strokeWidth={26} aria-hidden>
      <path d="M15.6019 115.219L7.98782 34.9626C6.60959 20.4353 18.0347 7.875 32.6272 7.875H70.0193C79.0863 7.875 87.4276 12.833 91.7605 20.7978L135.897 101.931C139.784 109.077 139.912 117.677 136.238 124.936L91.6007 213.115C87.3867 221.44 78.8491 226.688 69.5187 226.688H32.6404C18.0431 226.688 6.61648 214.119 8.0022 199.588L15.6007 119.906C15.7494 118.347 15.7498 116.778 15.6019 115.219Z" />
      <path d="M283.234 115.219L290.848 34.9626C292.226 20.4353 280.801 7.875 266.209 7.875H228.817C219.75 7.875 211.408 12.833 207.075 20.7978L162.939 101.931C159.052 109.077 158.924 117.677 162.598 124.936L207.235 213.115C211.449 221.44 219.987 226.688 229.317 226.688H266.196C280.793 226.688 292.219 214.119 290.834 199.588L283.235 119.906C283.087 118.347 283.086 116.778 283.234 115.219Z" />
    </svg>
  );
}
