// Video Studio: cut the main clip (split / remove parts, trim edges), lay extra videos and
// sounds on tracks above and below it, frame for social networks (crop, rotate, flip),
// fades and volume. The preview plays the edit live — removed parts are skipped, track
// clips play in sync, fades darken and quiet it — and the export runs through FFmpeg with
// the same recipe (see `ffmpeg/video_edit.rs`).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AudioLines,
  Captions,
  Mic,
  Square,
  SplitSquareHorizontal,
  Check,
  Type,
  Film,
  ImagePlus,
  Italic,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  FlipHorizontal2,
  FlipVertical2,
  Music2,
  Pause,
  Play,
  Plus,
  Redo2,
  Save,
  RotateCcw,
  RotateCw,
  Scissors,
  SkipBack,
  Smartphone,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
} from "lucide-react";

import { lockedAspect, nameSuffix, platforms, rotatedSize, type CropRect, type Framing } from "../../lib/edit";
import { spring } from "../../lib/motion";
import {
  addMedia,
  saveRecording,
  mediaDuration as recordingLength,
  addTextImage,
  pickCaptions,
  grabFrame,
  renderForEditor,
  saveProject,
  shortcut,
  type OpenedProject,
  audioPeaks,
  isMac,
  isTauri,
  mediaDuration,
  mediaUrl,
  revealOutput,
  videoFilmstrip,
  videoProxy,
  type Filmstrip,
  appWindow,
} from "../../lib/platform";
import { summarize, type useConversion } from "../../lib/useConversion";
import { useDragScroll } from "../../lib/useDragScroll";
import { useHistory } from "../../lib/useHistory";
import { CopyFilesButton } from "../CopyFilesButton";
import type { FileEntry } from "../../lib/types";
import {
  CANVAS_BLUR,
  CANVAS_RADIUS,
  CANVAS_SCALE,
  EMPTY_VIDEO_RECIPE,
  MIN_PART,
  clipEnd,
  clipLength,
  clipFade,
  dipAt,
  overlapOf,
  overlapping,
  NO_TRANSITION,
  clock,
  fadeLevel,
  fillScale,
  forExport,
  frameVideo,
  kept,
  layout,
  outputDuration,
  partAtOutput,
  splitAtOutput,
  LOOKS,
  NEUTRAL_FX,
  NEUTRAL_LOOK,
  lookIsNeutral,
  sanitizeSnapshot,
  speedOf,
  type AudioFx,
  type Look,
  splitClip,
  toExportClips,
  audioTargets,
  videoTargets,
  type ClipRect,
  type ExportClip,
  type StudioSnapshot,
  type Segment,
  type TrackClip,
  type VideoRecipe,
} from "../../lib/video";
import { Slider } from "./ImageStudio";
import { insideZone, placeInZone, safeZone, zoneRight, type SafeZone } from "../../lib/safeZone";
import { FramingPicker } from "./FramingPicker";
import { SafeZoneGuide } from "./SafeZone";
import { SectionHead } from "./Hint";
import { ACCENT_COLORS, CAPTION_DEFAULT, TEXT_COLORS, TEXT_DEFAULT, TEXT_FONTS, TEXT_LENGTH, TEXT_MOTIONS, TEXT_SIZE, drawText, fontAvailable, textMotion, textPng, type TextInk, type TextStyle } from "../../lib/text";
import { CropFrame } from "./StudioCanvas";
import { GrainOverlay, LookFilter, useAudioFx, vignetteStyle } from "./effects";
import { VideoTimeline, type Lane, type Selection } from "./VideoTimeline";
import "./ImageStudio.css";
import "./VideoStudio.css";

interface StudioState {
  framing: Framing;
  recipe: VideoRecipe;
  clips: TrackClip[];
  /** Tracks the user created, empty ones included. */
  lanes: Lane[];
}

type Tab = "cut" | "frame" | "look" | "sound";
type Source = "original" | "preparing" | "proxy" | "failed";

const STRIP_FRAMES = 16;
const PEAKS = 1200;

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/** Turns a saved project back into editor state (files mapped to the fresh ids). */
function restoreProject(project: OpenedProject | undefined, file: FileEntry) {
  if (!project || (file.kind !== "video" && file.kind !== "audio")) return null;
  const snap = sanitizeSnapshot(project.studio, file.kind, project.files.length);
  if (!snap) return null;
  let missing = 0;
  const clips: TrackClip[] = [];
  for (const c of snap.clips) {
    if (c.text) continue;
    const source = project.files[c.fileKey];
    if (!source) {
      missing += 1;
      continue;
    }
    const { fileKey: _key, ...rest } = c;
    clips.push({ ...rest, fileId: source.id, name: source.name });
  }
  for (const c of snap.clips) {
    if (!c.text) continue;
    const { fileKey: _key, ...rest } = c;
    clips.push({ ...rest, fileId: -1, name: "Text" });
  }
  const state: StudioState = {
    framing: snap.framing,
    recipe: snap.recipe,
    clips,
    lanes: snap.lanes,
  };
  return { state, target: snap.target, quality: snap.quality, missing };
}

/** What the app can ask of an open editor. */
export interface StudioApi {
  /** Saves the project; resolves to false if cancelled or failed. */
  save: (saveAs?: boolean) => Promise<boolean>;
  /** Replaces the edit's sound with `file` (a mix from the Audio Studio), from the start. */
  applySoundtrack?: (file: FileEntry) => Promise<void>;
  /** The editor's state as a project would store it (for the session). */
  snapshot: () => { fileIds: number[]; studio: unknown; slot: number | null };
}

/** How to capture a voice-over, best first; the next one is tried if the system ends a recording
 *  before any sound comes. `voice` is the system's echo and noise processing: on a Mac it takes
 *  over the sound output as well, and may fail while the edit plays. */
const CAPTURE = isMac
  ? [
      { voice: false, mime: "audio/mp4" },
      { voice: true, mime: "audio/webm;codecs=opus" },
    ]
  : [
      { voice: true, mime: "audio/webm;codecs=opus" },
      { voice: false, mime: "audio/webm;codecs=opus" },
    ];

export function VideoStudio({
  file,
  conversion,
  active = true,
  project,
  onDirty,
  apiRef,
  onEditFrame,
  onEditSound,
  linkedVideo,
  onUseInVideo,
}: {
  file: FileEntry;
  conversion: ReturnType<typeof useConversion>;
  /** The studio's tab is in front (keys act, playback runs). */
  active?: boolean;
  /** Opened from a project file. */
  project?: OpenedProject;
  /** Unsaved changes, for the tab's dot and the "Save changes?" question. */
  onDirty?: (dirty: boolean) => void;
  apiRef?: { current: StudioApi | null };
  /** Opens a grabbed frame in the photo editor. */
  onEditFrame?: (file: FileEntry) => void;
  /** Opens the edit's sound in the audio editor. */
  onEditSound?: (file: FileEntry) => void;
  /** Audio opened from a video editor: its name, and how the finished mix goes back. */
  linkedVideo?: string;
  onUseInVideo?: (file: FileEntry) => Promise<void>;
}) {
  const [restored] = useState(() => restoreProject(project, file));
  const activeRef = useRef(active);
  activeRef.current = active;
  // The same studio edits sound: the main track is the audio file, the stage shows its waveform.
  const audioMain = file.kind === "audio";
  const history = useHistory<StudioState>(restored?.state ?? { framing: { kind: "original" }, recipe: EMPTY_VIDEO_RECIPE, clips: [], lanes: [] });
  const { framing, recipe, clips, lanes } = history.value;
  const [tab, setTab] = useState<Tab>("cut");
  const [target, setTarget] = useState(restored?.target ?? (audioMain ? "mp3" : "mp4"));
  const [quality, setQuality] = useState(restored?.quality ?? (audioMain ? audioTargets[0].qualities[0].id : "source"));
  // Room for editing: the timeline's height (drag the bar above it) and the side panel.
  const [timelineHeight, setTimelineHeight] = useState<number | null>(() => Number(localStorage.getItem("mpegio.timelineHeight")) || null);
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem("mpegio.studioPanel") !== "closed");
  useEffect(() => localStorage.setItem("mpegio.studioPanel", panelOpen ? "open" : "closed"), [panelOpen]);
  const stageRef = useRef<HTMLDivElement>(null);
  const resizeTimeline = (e: React.PointerEvent) => {
    const stage = stageRef.current;
    const timeline = stage?.querySelector<HTMLElement>(".vtimeline");
    if (!stage || !timeline) return;
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = timeline.getBoundingClientRect().height;
    const max = stage.getBoundingClientRect().height - 220;
    let latest = h0;
    const move = (ev: PointerEvent) => {
      latest = Math.round(Math.min(Math.max(h0 - (ev.clientY - y0), 110), Math.max(110, max)));
      setTimelineHeight(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing-rows");
      localStorage.setItem("mpegio.timelineHeight", String(latest));
    };
    document.body.classList.add("resizing-rows");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // ---- media: player source (original, or a playable copy), size, duration, filmstrip ----
  const videoRef = useRef<HTMLMediaElement>(null);
  const [mainPeaks, setMainPeaks] = useState<Uint8Array | undefined>(undefined);
  const [source, setSource] = useState<Source>("original");
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [duration, setDuration] = useState(0);
  const [strip, setStrip] = useState<Filmstrip | null>(null);

  useEffect(() => {
    let cancelled = false;
    audioPeaks(file.id, 3000).then((p) => !cancelled && setMainPeaks(p), () => {});
    if (audioMain) {
      return () => {
        cancelled = true;
      };
    }
    videoFilmstrip(file.id, STRIP_FRAMES, 160).then(
      (s) => {
        if (cancelled) return s.frames.forEach((u) => u && URL.revokeObjectURL(u));
        setStrip(s);
        if (s.width && s.height) setSize({ w: s.width, h: s.height });
        if (s.duration > 0 && Number.isFinite(s.duration)) setDuration((d) => d || s.duration);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [file.id]);

  const switchToProxy = useCallback(async () => {
    if (!isTauri || source !== "original") {
      setSource("failed");
      return;
    }
    setSource("preparing");
    try {
      await videoProxy(file.id);
      setSource("proxy");
    } catch {
      setSource("failed");
    }
  }, [file.id, source]);

  const onMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    // A codec the web view can't decode may still report audio but no picture.
    if (v instanceof HTMLVideoElement && v.videoWidth === 0 && source === "original") {
      void switchToProxy();
      return;
    }
    if (Number.isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
    if (v instanceof HTMLVideoElement) setSize((s) => s ?? { w: v.videoWidth, h: v.videoHeight });
  };

  // The whole clip is one part until the first cut (not an undo step).
  useEffect(() => {
    if (duration > 0 && recipe.segments.length === 0) {
      history.set((s) => ({ ...s, recipe: { ...s.recipe, segments: [{ start: 0, end: duration }] } }));
    }
  }, [duration, recipe.segments.length, history]);

  const parts = useMemo(() => (duration > 0 ? kept(recipe, duration) : []), [recipe, duration]);
  // The main clip's length, and the result's: track clips running past V1 make it longer.
  const mainTotal = duration > 0 ? outputDuration(recipe, duration) : 0;
  // Crossfade / slide / zoom: consecutive parts overlap by this much.
  const ov = overlapOf(recipe, parts);
  const total = duration > 0 ? Math.max(mainTotal, ...clips.map(clipEnd)) : 0;

  // ---- track media: filmstrips (video), waveforms (audio), playable copies ----
  const [strips, setStrips] = useState<Record<number, Filmstrip>>({});
  const [peaks, setPeaks] = useState<Record<number, Uint8Array>>({});
  const [proxied, setProxied] = useState<Record<number, "preparing" | "ready" | "failed">>({});
  const loadTrackMedia = useCallback(async (fileId: number, kind: "video" | "audio") => {
    if (kind === "video") {
      videoFilmstrip(fileId, 10, 120).then((s) => setStrips((m) => ({ ...m, [fileId]: s })), () => {});
    }
    audioPeaks(fileId, PEAKS).then((p) => setPeaks((m) => ({ ...m, [fileId]: p })), () => {});
  }, []);
  const proxyTrack = async (fileId: number) => {
    if (!isTauri || proxied[fileId]) return;
    setProxied((m) => ({ ...m, [fileId]: "preparing" }));
    try {
      await videoProxy(fileId);
      setProxied((m) => ({ ...m, [fileId]: "ready" }));
    } catch {
      setProxied((m) => ({ ...m, [fileId]: "failed" }));
    }
  };

  // ---- playback, in output time: the main clip plays part by part (any order), tracks follow ----
  const [out, setOut] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [selection, setSelection] = useState<Selection>({ kind: "part", index: 0 });
  const live = useRef({ recipe, parts, clips, total, mainTotal, duration, out, ov });
  live.current = { recipe, parts, clips, total, mainTotal, duration, out, ov };
  const outRef = useRef(0);
  const moveOut = (o: number) => {
    outRef.current = o;
    setOut(o);
  };
  const clipEls = useRef(new Map<string, HTMLMediaElement>());
  const playingRef = useRef(false);
  playingRef.current = playing;
  const curPart = useRef(0);
  // While an edge is trimmed the player shows that source frame; don't snap it back.
  const scrubbing = useRef(false);
  const outTime = out;

  /** Volume, fades and track clips at output time `o`; returns the fade level. */
  const sync = useCallback((o: number, isPlaying: boolean) => {
    const { recipe: r, clips: cs, total: tot, mainTotal: mt, parts: ps } = live.current;
    const dip = o < mt ? dipAt(r, ps, o) : 0;
    veilWhite.current = dip > 0 && r.transition.kind === "white";
    const level = Math.min(tot > 0 ? fadeLevel(r, o, tot) : 1, 1 - dip);
    const v = videoRef.current;
    if (v) {
      v.volume = Math.min(1, Math.max(0, r.volume * level));
      v.muted = r.volume === 0 || o >= mt;
    }
    for (const c of cs) {
      const el = clipEls.current.get(c.id);
      if (!el) continue;
      const active = o >= c.at && o < clipEnd(c) && o < tot;
      const fade = active ? clipFade(c, o - c.at) : 0;
      if (el instanceof HTMLVideoElement) el.style.opacity = String(fade);
      if (!active) {
        if (!el.paused) el.pause();
        continue;
      }
      const at = c.start + (o - c.at);
      if (Math.abs(el.currentTime - at) > (isPlaying ? 0.25 : 0.04)) el.currentTime = at;
      el.volume = Math.min(1, Math.max(0, c.volume * level * fade));
      el.muted = c.volume === 0;
      // play() resolves later; if playback stopped meanwhile, stop this clip too.
      if (isPlaying && el.paused) void el.play().then(() => !playingRef.current && el.pause(), () => {});
      if (!isPlaying && !el.paused) el.pause();
    }
    return level;
  }, []);
  const [veil, setVeil] = useState(0);
  // Held: the picture without its look and effects (before / after).
  const [compare, setCompare] = useState(false);
  // The veil is white while dipping through white, black otherwise.
  const veilWhite = useRef(false);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let prev = performance.now();
    const stop = (at: number) => {
      const v = videoRef.current;
      const { parts: p, mainTotal: mt } = live.current;
      v?.pause();
      if (v && at <= mt + 0.001 && p.length) {
        // Ends on the main clip: keep its last frame on screen.
        curPart.current = p.length - 1;
        v.currentTime = Math.max(0, p[p.length - 1].end - 0.04);
      }
      playingRef.current = false;
      setPlaying(false);
      moveOut(at);
      sync(at, false);
    };
    const tick = (now: number) => {
      const dt = Math.min(0.25, (now - prev) / 1000);
      prev = now;
      const v = videoRef.current;
      const { parts: p, total: tot, mainTotal: mt, ov: lap } = live.current;
      if (!v || !p.length) return;
      let o: number;
      if (curPart.current >= p.length) {
        // Past the main clip: black frame, the track clips carry on, on the clock.
        o = outRef.current + dt;
      } else {
        let i = curPart.current;
        let seg = p[i];
        // With overlapping transitions the next part takes over where the overlap begins.
        const tail = i < p.length - 1 ? lap * speedOf(seg) : 0;
        const finished = v.currentTime >= seg.end - tail - 0.02;
        if (finished || v.currentTime < seg.start - 0.25) {
          // This part is done (or the player drifted): on to the next part.
          if (finished) i += 1;
          if (i >= p.length) {
            v.pause();
            curPart.current = p.length;
            o = mt;
          } else {
            curPart.current = i;
            seg = p[i];
            v.currentTime = seg.start;
            v.playbackRate = speedOf(seg);
            o = layout(p, lap)[i].at;
          }
        } else {
          if (v.playbackRate !== speedOf(seg)) v.playbackRate = speedOf(seg);
          o = layout(p, lap)[i].at + Math.min(Math.max(v.currentTime - seg.start, 0), seg.end - seg.start) / speedOf(seg);
        }
      }
      if (o >= tot - 0.001) {
        stop(tot);
        return;
      }
      moveOut(o);
      setVeil(1 - sync(o, true));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, sync]);

  // While paused, edits (fades, volume, tracks) show at once.
  useEffect(() => {
    if (!playing) setVeil(1 - sync(out, false));
  }, [recipe, parts, clips, out, playing, sync]);

  /** Shows source frame `t` of the main clip (while trimming) without moving the playhead. */
  const seekSource = useCallback((t: number) => {
    scrubbing.current = true;
    const v = videoRef.current;
    if (v) v.currentTime = Math.min(Math.max(t, 0), Math.max(0, live.current.duration - 0.02));
  }, []);

  const seekOutput = useCallback((o: number) => {
    const { parts: p, total: tot, mainTotal: mt, ov: lap } = live.current;
    if (!p.length) return;
    const clamped = Math.min(Math.max(o, 0), tot);
    const v = videoRef.current;
    if (clamped >= mt - 0.001 && tot > mt + 0.001) {
      // After the main clip: black until the tracks end.
      curPart.current = p.length;
      v?.pause();
    } else {
      const { index, into } = partAtOutput(p, Math.min(clamped, mt - 0.001), lap);
      curPart.current = index;
      const seg = p[index];
      if (v) {
        v.currentTime = Math.max(0, seg.start + Math.min(into * speedOf(seg), seg.end - seg.start - 0.02));
        v.playbackRate = speedOf(seg);
      }
    }
    moveOut(clamped);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // After cuts, moves and reorders the picture under the playhead follows (not mid-trim).
  useEffect(() => {
    if (playingRef.current || scrubbing.current) return;
    seekOutput(Math.min(live.current.out, live.current.total));
  }, [parts, seekOutput]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    const { duration: d, total: tot } = live.current;
    if (!v || !d) return;
    if (playingRef.current) {
      v.pause();
      playingRef.current = false;
      setPlaying(false);
      sync(outRef.current, false);
      return;
    }
    // From the end, start over; otherwise make sure the player sits on the playhead's frame.
    const from = outRef.current >= tot - 0.05 ? 0 : outRef.current;
    seekOutput(from);
    playingRef.current = true;
    sync(from, true);
    if (curPart.current >= live.current.parts.length) {
      setPlaying(true); // only track clips play from here
      return;
    }
    v.play().then(
      () => setPlaying(true),
      () => {
        playingRef.current = false;
        setPlaying(false);
      },
    );
  }, [sync, seekOutput]);

  // ---- editing ----
  const setParts = (next: Segment[], commit: boolean) => {
    if (commit) scrubbing.current = false;
    (commit ? history.commit : history.set)((st) => ({ ...st, recipe: { ...st.recipe, segments: next } }));
  };
  const setClips = (next: TrackClip[], commit: boolean) => (commit ? history.commit : history.set)((st) => ({ ...st, clips: next }));
  const setRecipe = (patch: Partial<VideoRecipe>, commit: boolean) =>
    (commit ? history.commit : history.set)((st) => ({ ...st, recipe: { ...st.recipe, ...patch } }));

  const selectedClip = selection?.kind === "clip" ? clips.find((c) => c.id === selection.id) : undefined;
  const selectedPart = selection?.kind === "part" ? parts[selection.index] : undefined;
  const setPartSpeed = (speed: number, commit: boolean) => {
    if (selection?.kind !== "part" || !parts[selection.index]) return;
    const i = selection.index;
    setParts(parts.map((p, j) => (j === i ? { ...p, speed } : p)), commit);
  };
  const setLook = (patch: Partial<Look>, commit: boolean) => setRecipe({ look: { ...recipe.look, ...patch } }, commit);
  const setFx = (patch: Partial<AudioFx>, commit: boolean) => setRecipe({ audioFx: { ...recipe.audioFx, ...patch } }, commit);
  // A frame of the video for the look thumbnails.
  const thumb = strip?.frames[Math.floor(strip.frames.length / 2)] || strip?.frames.find(Boolean);
  // Live sound effects (EQ, clear voice, echo) through Web Audio.
  useAudioFx(videoRef, recipe.audioFx);

  const split = () => {
    if (selectedClip) {
      const halves = splitClip(selectedClip, out, uid());
      if (halves) {
        setClips(clips.flatMap((c) => (c.id === selectedClip.id ? halves : [c])), true);
        setSelection({ kind: "clip", id: halves[1].id });
      }
      return;
    }
    const next = splitAtOutput(parts, out, ov);
    if (next !== parts) {
      setParts(next, true);
      setSelection({ kind: "part", index: partAtOutput(next, out + 0.001, ov).index });
    }
  };
  const removeSelected = () => {
    if (selectedClip) {
      setClips(clips.filter((c) => c.id !== selectedClip.id), true);
      setSelection(null);
      return;
    }
    if (selection?.kind !== "part" || parts.length < 2 || !parts[selection.index]) return;
    const next = parts.filter((_, i) => i !== selection.index);
    setParts(next, true);
    setSelection({ kind: "part", index: Math.min(selection.index, next.length - 1) });
  };
  /** The part under the playhead starts ("in") or ends ("out") at the playhead. */
  const setEdge = (edge: "start" | "end") => {
    if (!parts.length) return;
    const { index, into } = partAtOutput(parts, out, ov);
    const sp = parts[index];
    const t = sp.start + into * speedOf(sp);
    const updated =
      edge === "start" ? { ...sp, start: Math.min(Math.max(t, 0), sp.end - MIN_PART) } : { ...sp, end: Math.max(Math.min(t, duration), sp.start + MIN_PART) };
    setParts(parts.map((p, j) => (j === index ? updated : p)), true);
  };

  /** A main part dragged up onto a video track becomes a clip there (and leaves V1). */
  const detachPart = (index: number, lane: number, at: number) => {
    if (parts.length < 2 || !parts[index]) return;
    const sp = parts[index];
    const id = uid();
    history.commit((st) => ({
      ...st,
      recipe: { ...st.recipe, segments: parts.filter((_, i) => i !== index) },
      clips: [
        ...st.clips,
        { id, fileId: file.id, name: file.name, kind: audioMain ? "audio" : "video", lane, at, start: sp.start, end: sp.end, volume: Math.min(1, st.recipe.volume), sourceDuration: duration, rect: null },
      ],
      lanes: st.lanes.some((x) => x.kind === (audioMain ? "audio" : "video") && x.lane === lane) ? st.lanes : [...st.lanes, { kind: audioMain ? "audio" : "video", lane }],
    }));
    setSelection({ kind: "clip", id });
  };

  // ---- picture in picture ----
  const frameAspect = (() => {
    if (recipe.canvas && recipe.size) return recipe.size.width / recipe.size.height;
    if (!size) return 16 / 9;
    const turned = rotatedSize(size, recipe.rotate);
    const c = recipe.crop ?? { x: 0, y: 0, width: 1, height: 1 };
    return (turned.w * c.width) / (turned.h * c.height);
  })();
  // ---- text: drawn once per look / width / frame shape, reused for the preview ----
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    // The bundled fonts load on first use: ask for them before drawing text.
    const fonts = document.fonts;
    if (!fonts) return;
    void Promise.all([fonts.load('800 40px "Geist Variable"'), fonts.load('800 40px "Geist Mono Variable"')])
      .catch(() => undefined)
      .then(() => fonts.ready)
      .then(() => setFontsReady(true));
  }, []);
  const textFonts = useMemo(() => TEXT_FONTS.filter((f) => fontAvailable(f.id)), []);

  // ---- full screen: just the picture, for watching ----
  const [theater, setTheater] = useState(false);
  const toggleTheater = useCallback((on?: boolean) => setTheater((t) => (on ?? !t)), []);
  useEffect(() => {
    void appWindow.setFullscreen(theater);
    // The app's title and status bars step aside while watching.
    document.documentElement.classList.toggle("theater-on", theater);
    if (!theater) return;
    // Leaving the browser's full screen (its own Esc) leaves ours too.
    const left = () => !document.fullscreenElement && setTheater(false);
    document.addEventListener("fullscreenchange", left);
    return () => {
      document.removeEventListener("fullscreenchange", left);
      document.documentElement.classList.remove("theater-on");
    };
  }, [theater]);
  useEffect(() => {
    if (!active && theater) setTheater(false);
  }, [active, theater]);
  const textCache = useRef(new Map<string, { url: string; aspect: number; ink: TextInk }>());
  const textRender = (c: TrackClip) => {
    const width = c.rect?.width ?? 0.8;
    const key = `${JSON.stringify(c.text)}|${width.toFixed(4)}|${frameAspect.toFixed(4)}|${fontsReady}`;
    let r = textCache.current.get(key);
    if (!r) {
      const { canvas, ink } = drawText(c.text ?? TEXT_DEFAULT, width, frameAspect);
      r = { url: canvas.toDataURL("image/png"), aspect: canvas.width / canvas.height, ink };
      textCache.current.set(key, r);
      if (textCache.current.size > 400) textCache.current.delete(textCache.current.keys().next().value as string);
    }
    return r;
  };
  const aspectOf = (c: TrackClip) => {
    if (c.text) return textRender(c).aspect;
    const st = c.fileId === file.id ? strip : strips[c.fileId];
    if (st?.width && st.height) return st.width / st.height;
    return c.fileId === file.id && size ? size.w / size.h : 16 / 9;
  };
  /** Window height as a fraction of the frame, for width `w`. */
  const pipHeight = (c: TrackClip, w: number) => (w * frameAspect) / aspectOf(c);
  const setClipRect = (id: string, rect: ClipRect | null, commit: boolean) =>
    setClips(clips.map((c) => (c.id === id ? { ...c, rect } : c)), commit);
  const placeWindow = (c: TrackClip, where: "tl" | "tr" | "bl" | "br" | "c", width = c.rect?.width ?? 0.35) => {
    const h = pipHeight(c, width);
    const mx = 0.04;
    const my = 0.04 * frameAspect;
    const left = where === "tl" || where === "bl" ? mx : where === "c" ? (1 - width) / 2 : 1 - width - mx;
    const top = where === "tl" || where === "tr" ? my : where === "c" ? (1 - h) / 2 : 1 - h - my;
    setClipRect(c.id, { x: Math.max(0, left), y: Math.max(0, Math.min(top, 1 - h)), width, radius: c.rect?.radius ?? 0 }, true);
  };

  // ---- safe zone: what the social app's own buttons leave free (vertical presets) ----
  const zone = useMemo(() => safeZone(framing), [framing]);
  const [showZone, setShowZone] = useState(() => localStorage.getItem("mpegio.safeZone") !== "off");
  useEffect(() => localStorage.setItem("mpegio.safeZone", showZone ? "on" : "off"), [showZone]);
  const textOutside =
    zone !== null &&
    clips.some((c) => {
      if (!c.text || !c.rect || (selectedClip?.id !== c.id && (out < c.at || out >= c.at + clipLength(c)))) return false;
      const { ink } = textRender(c);
      const { x, y, width } = c.rect;
      const height = pipHeight(c, width);
      return !insideZone(zone, { left: x + ink.left * width, right: x + ink.right * width, top: y + ink.top * height, bottom: y + ink.bottom * height });
    });
  /** A new text block at the bottom: of the safe zone (smaller if it has to be), or of the frame. */
  const atBottom = (clip: TrackClip, fallback: (c: TrackClip) => ClipRect): TrackClip => {
    if (!zone || !clip.text || !clip.rect) return { ...clip, rect: fallback(clip) };
    const room = zoneRight(zone, zone.bottom) - zone.left;
    const k = Math.min(1, room / clip.rect.width);
    const fitted = { ...clip, text: { ...clip.text, size: Math.max(TEXT_SIZE.min, clip.text.size * k) } };
    return { ...fitted, rect: placeInZone(zone, "bottom", clip.rect.width * k, (w) => pipHeight({ ...fitted, rect: { x: 0, y: 0, width: w } }, w)) };
  };

  // ---- text and captions (on a video track above the picture) ----
  const textLane = (st: StudioState) => {
    const withText = st.clips.find((c) => c.text)?.lane;
    if (withText) return withText;
    const used = [...st.clips.filter((c) => c.kind === "video").map((c) => c.lane), ...st.lanes.filter((l) => l.kind === "video").map((l) => l.lane)];
    return Math.min(16, Math.max(1, ...used) + 1);
  };
  const withLane = (st: StudioState, lane: number) => (st.lanes.some((l) => l.kind === "video" && l.lane === lane) ? st.lanes : [...st.lanes, { kind: "video" as const, lane }]);
  const addText = () => {
    const id = uid();
    history.commit((st) => {
      const lane = textLane(st);
      const at = Math.max(0, Math.min(out, total - 0.5));
      const rect = { x: 0.1, y: 0.7, width: 0.8 };
      const clip = atBottom({ id, fileId: -1, name: "Text", kind: "video", lane, at, start: 0, end: 3, volume: 0, sourceDuration: 3600, rect, text: { ...TEXT_DEFAULT } }, () => rect);
      return { ...st, clips: [...st.clips, clip], lanes: withLane(st, lane) };
    });
    setSelection({ kind: "clip", id });
    setTab("cut");
  };
  const [captionNote, setCaptionNote] = useState<string | null>(null);
  const importCaptions = async () => {
    setCaptionNote(null);
    try {
      const cues = await pickCaptions();
      if (!cues?.length) return;
      const room = Math.max(0, 120 - clips.filter((c) => c.text).length);
      const used = [...clips.filter((c) => c.kind === "video").map((c) => c.lane), ...lanes.filter((l) => l.kind === "video").map((l) => l.lane)];
      const lane = Math.min(16, Math.max(1, ...used) + 1);
      const fresh: TrackClip[] = cues.slice(0, room).map((q) => {
        const clip: TrackClip = { id: uid(), fileId: -1, name: "Caption", kind: "video", lane, at: q.start, start: 0, end: Math.max(0.2, q.end - q.start), volume: 0, sourceDuration: 3600, rect: { x: 0.1, y: 0.8, width: 0.8 }, text: { ...CAPTION_DEFAULT, content: q.text.slice(0, TEXT_LENGTH) } };
        // At the bottom, whatever the number of lines.
        return atBottom(clip, (c) => {
          const h = pipHeight(c, 0.8);
          return { x: 0.1, y: Math.max(0, Math.min(1 - h, 0.93 - h)), width: 0.8 };
        });
      });
      if (!fresh.length) return;
      history.commit((st) => ({ ...st, clips: [...st.clips, ...fresh], lanes: withLane(st, lane) }));
      setSelection({ kind: "clip", id: fresh[0].id });
      if (cues.length > fresh.length) setCaptionNote(`Imported the first ${fresh.length} of ${cues.length} captions.`);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : String(err));
    }
  };
  const setText = (id: string, patch: Partial<TextStyle>, commit: boolean) =>
    setClips(clips.map((c) => (c.id === id && c.text ? { ...c, text: { ...c.text, ...patch } } : c)), commit);
  /** Puts a text block at the top, middle or bottom, centred — of the safe zone if there is one. */
  const placeText = (c: TrackClip, where: "top" | "middle" | "bottom") => {
    const w = c.rect?.width ?? 0.8;
    if (zone) {
      const heightAt = (width: number) => pipHeight({ ...c, rect: { x: 0, y: 0, width } }, width);
      setClipRect(c.id, placeInZone(zone, where, w, heightAt), true);
      return;
    }
    const h = pipHeight(c, w);
    const y = where === "top" ? 0.07 : where === "middle" ? (1 - h) / 2 : 0.93 - h;
    setClipRect(c.id, { x: (1 - w) / 2, y: Math.max(0, Math.min(1 - h, y)), width: w }, true);
  };

  // ---- voice-over: record from the microphone while the edit plays ----
  const [recording, setRecording] = useState<{ at: number; started: number } | null>(null);
  const [recordClock, setRecordClock] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const stopAsked = useRef(false);
  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setRecordClock((performance.now() - recording.started) / 1000), 200);
    return () => window.clearInterval(timer);
  }, [recording]);
  const startRecording = async (attempt = 0) => {
    const { voice, mime } = CAPTURE[attempt];
    setLinkError(null);
    stopAsked.current = false;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: voice, noiseSuppression: voice, autoGainControl: voice } });
    } catch (err) {
      setRecording(null);
      const denied = err instanceof DOMException && err.name === "NotAllowedError";
      const where = isMac ? "System Settings → Privacy & Security → Microphone" : "Windows Settings → Privacy & security → Microphone";
      setLinkError(denied ? `Allow the microphone for mpegIO in ${where}` : "No working microphone found. Connect one and try again");
      return;
    }
    if (stopAsked.current) {
      // Stopped while the microphone was opening.
      stream.getTracks().forEach((t) => t.stop());
      setRecording(null);
      return;
    }
    const microphone = stream.getAudioTracks()[0]?.label;
    const rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(mime) ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    const at = out;
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      if (playingRef.current) togglePlay();
      const bytes = new Uint8Array(await new Blob(chunks, { type: rec.mimeType }).arrayBuffer());
      if (bytes.length < 1000 && !stopAsked.current) {
        // The system ended the recording before any sound came: try the other way to capture.
        seekOutput(at);
        if (attempt + 1 < CAPTURE.length) return void startRecording(attempt + 1);
        setLinkError(`No sound from ${microphone || "the microphone"}. Choose another input in ${isMac ? "System Settings → Sound" : "Windows Settings → System → Sound"}`);
      }
      setRecording(null);
      if (bytes.length < 1000) return;
      try {
        const f = await saveRecording(bytes);
        let length = await recordingLength(f.id, "audio").catch(() => 0);
        if (!length) length = Math.max(0.5, (performance.now() - started) / 1000);
        const id = uid();
        history.commit((st) => {
          const used = [...st.clips.filter((c) => c.kind === "audio").map((c) => c.lane), ...st.lanes.filter((l) => l.kind === "audio").map((l) => l.lane)];
          const lane = Math.min(16, Math.max(0, ...used) + 1);
          return {
            ...st,
            clips: [...st.clips, { id, fileId: f.id, name: f.name, kind: "audio", lane, at, start: 0, end: length, volume: 1, sourceDuration: length, rect: null }],
            lanes: [...st.lanes, { kind: "audio", lane }],
          };
        });
        setSelection({ kind: "clip", id });
      } catch (err) {
        setLinkError(err instanceof Error ? err.message : String(err));
      }
    };
    recorder.current = rec;
    const started = performance.now();
    rec.start(500);
    setRecordClock(0);
    setRecording({ at, started });
    // The edit plays along, so the voice can follow the picture (use headphones).
    if (!playingRef.current) togglePlay();
  };
  const stopRecording = () => {
    stopAsked.current = true;
    if (recorder.current?.state === "recording") recorder.current.stop();
  };

  /** A new, empty track; a file is chosen for it afterwards. */
  const addLane = (kind: "video" | "audio") => {
    const used = [...clips.filter((c) => c.kind === kind).map((c) => c.lane), ...lanes.filter((l) => l.kind === kind).map((l) => l.lane)];
    const lane = kind === "video" ? Math.max(1, ...used) + 1 : Math.max(0, ...used) + 1;
    history.commit((s) => ({ ...s, lanes: [...s.lanes, { kind, lane }] }));
  };
  const removeLane = (l: Lane) => {
    history.commit((s) => ({
      ...s,
      lanes: s.lanes.filter((x) => !(x.kind === l.kind && x.lane === l.lane)),
      clips: s.clips.filter((c) => !(c.kind === l.kind && c.lane === l.lane)),
    }));
    if (selectedClip && selectedClip.kind === l.kind && selectedClip.lane === l.lane) setSelection(null);
  };
  /** Picks files from a folder and lays them on track `l`, from the playhead on. */
  const addToLane = async (l: Lane) => {
    const kind = l.kind;
    const lane = l.lane;
    const added = await addMedia(kind).catch(() => []);
    if (!added.length) return;
    // From the playhead, after anything already on this track there.
    let at = clips
      .filter((c) => c.kind === kind && c.lane === lane && c.at <= outTime && clipEnd(c) > outTime)
      .reduce((m, c) => Math.max(m, clipEnd(c)), outTime);
    const fresh: TrackClip[] = [];
    for (const f of added) {
      let length = await mediaDuration(f.id, kind).catch(() => 0);
      if (!length && kind === "video") length = await videoFilmstrip(f.id, 1, 32).then((s) => s.duration, () => 0);
      if (!length) length = 10;
      fresh.push({ id: uid(), fileId: f.id, name: f.name, kind, lane, at, start: 0, end: length, volume: 1, sourceDuration: length, rect: null });
      at += length;
    }
    history.commit((s) => ({
      ...s,
      clips: [...s.clips, ...fresh],
      lanes: s.lanes.some((x) => x.kind === kind && x.lane === lane) ? s.lanes : [...s.lanes, { kind, lane }],
    }));
    setSelection({ kind: "clip", id: fresh[0].id });
  };

  const chooseFraming = (next: Framing) =>
    history.commit((s) => ({ ...s, framing: next, recipe: size ? frameVideo(s.recipe, next, size) : s.recipe }));
  const rotate = (delta: 90 | -90) =>
    history.commit((s) => {
      const r = { ...s.recipe, rotate: ((((s.recipe.rotate + delta) % 360) + 360) % 360) as VideoRecipe["rotate"] };
      return { ...s, recipe: size ? frameVideo(r, s.framing, size) : r };
    });
  const flip = (axis: "flipH" | "flipV") => history.commit((s) => ({ ...s, recipe: { ...s.recipe, [axis]: !s.recipe[axis] } }));
  const setCrop = (crop: CropRect, commit: boolean) => setRecipe({ crop }, commit);
  /** Crop to the preset (null), or the whole video on a background. */
  const setBackground = (background: "black" | "blur" | null) =>
    history.commit((s) => {
      const canvas = background ? { background, scale: s.recipe.canvas?.scale ?? 1, radius: s.recipe.canvas?.radius ?? 0 } : null;
      const r = { ...s.recipe, canvas };
      return { ...s, recipe: size ? frameVideo(r, s.framing, size) : r };
    });
  const setScale = (scale: number, commit: boolean) =>
    recipe.canvas && setRecipe({ canvas: { ...recipe.canvas, scale: Math.min(CANVAS_SCALE.max, Math.max(CANVAS_SCALE.min, scale)) } }, commit);
  // The preset's crop holds fewer pixels than the preset asks for: it exports smaller.
  const smallCrop = (() => {
    if (!size || !recipe.size || !recipe.crop) return null;
    const turned = rotatedSize(size, recipe.rotate);
    const w = Math.round((turned.w * recipe.crop.width) / 2) * 2;
    const h = Math.round((turned.h * recipe.crop.height) / 2) * 2;
    return w < recipe.size.width - 2 && h < recipe.size.height - 2 ? { w, h } : null;
  })();

  // ---- keyboard ----
  // ---- project: save, unsaved changes ----
  const [projectName, setProjectName] = useState<string | null>(project?.name ?? null);
  const [projectSlot, setProjectSlot] = useState<number | null>(project?.slot ?? null);
  // Restored with unsaved changes: dirty until saved.
  const [savedVersion, setSavedVersion] = useState(project?.dirty ? -1 : history.version);
  const [saveError, setSaveError] = useState<string | null>(null);
  const dirty = history.version !== savedVersion;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  const makeSnapshot = () => {
    const ids = [file.id];
    const keyOf = (id: number) => {
      let i = ids.indexOf(id);
      if (i < 0) i = ids.push(id) - 1;
      return i;
    };
    const snapshot: StudioSnapshot = {
      kind: audioMain ? "audio" : "video",
      framing,
      recipe,
      clips: clips.map(({ fileId, name: _name, ...c }) => ({ ...c, fileKey: c.text ? -1 : keyOf(fileId) })),
      lanes,
      target,
      quality,
    };
    return { ids, snapshot };
  };
  const save = async (saveAs = false) => {
    const version = history.version;
    const { ids, snapshot } = makeSnapshot();
    try {
      const saved = await saveProject(ids, snapshot, saveAs || !projectName, projectSlot);
      if (!saved) return false;
      setProjectName(saved.name);
      setProjectSlot(saved.slot);
      setSavedVersion(version);
      setSaveError(null);
      return true;
    } catch (err) {
      setSaveError(String(err));
      return false;
    }
  };
  /** The mix from the Audio Studio replaces every sound of the edit (they're in it). */
  const applySoundtrack = async (f: FileEntry) => {
    let length = await mediaDuration(f.id, "audio").catch(() => 0);
    if (!length) length = total;
    const id = uid();
    history.commit((s) => {
      const used = [...s.clips.filter((c) => c.kind === "audio").map((c) => c.lane), ...s.lanes.filter((l) => l.kind === "audio").map((l) => l.lane)];
      const lane = Math.max(0, ...used) + 1;
      return {
        ...s,
        recipe: { ...s.recipe, volume: 0 },
        clips: [
          ...s.clips.map((c) => ({ ...c, volume: 0 })),
          { id, fileId: f.id, name: f.name, kind: "audio", lane, at: 0, start: 0, end: length, volume: 1, sourceDuration: length, rect: null },
        ],
        lanes: [...s.lanes, { kind: "audio", lane }],
      };
    });
    setSelection({ kind: "clip", id });
  };
  if (apiRef)
    apiRef.current = {
      save,
      applySoundtrack,
      snapshot: () => {
        const { ids, snapshot } = makeSnapshot();
        return { fileIds: ids, studio: snapshot, slot: projectSlot };
      },
    };

  // Track clips' pictures and waveforms (also for clips restored from a project).
  const loadedMedia = useRef(new Set<number>());
  useEffect(() => {
    for (const c of clips) {
      if (c.text || loadedMedia.current.has(c.fileId)) continue;
      loadedMedia.current.add(c.fileId);
      void loadTrackMedia(c.fileId, c.kind);
    }
  }, [clips, loadTrackMedia]);

  // Another tab in front: playback pauses.
  useEffect(() => {
    if (!active && playingRef.current) togglePlay();
  }, [active, togglePlay]);

  const keys = useRef({ togglePlay, split, removeSelected, setEdge, seekOutput, outTime, total, save, theater, toggleTheater });
  keys.current = { togglePlay, split, removeSelected, setEdge, seekOutput, outTime, total, save, theater, toggleTheater };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      const el = e.target as HTMLElement;
      if (el?.tagName === "INPUT" && (el as HTMLInputElement).type !== "range") return;
      const k = keys.current;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) history.redo();
        else history.undo();
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        history.redo();
      } else if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void k.save(e.shiftKey);
      } else if (mod) {
        return;
      } else if (e.key === "Escape" && k.theater) {
        e.preventDefault();
        k.toggleTheater(false);
      } else if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        k.toggleTheater();
      } else if (k.theater && !(e.key === " " || e.key.toLowerCase() === "k" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End")) {
        // Watching: editing keys do nothing.
        return;
      } else if (e.key === "\\") {
        setCompare(true);
      } else if (e.key === " " || e.key.toLowerCase() === "k") {
        e.preventDefault();
        k.togglePlay();
      } else if (e.key.toLowerCase() === "s") {
        k.split();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        k.removeSelected();
      } else if (e.key.toLowerCase() === "i") {
        k.setEdge("start");
      } else if (e.key.toLowerCase() === "o") {
        k.setEdge("end");
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const step = e.shiftKey ? 1 : 1 / 30;
        k.seekOutput(k.outTime + (e.key === "ArrowRight" ? step : -step));
      } else if (e.key === "Home") {
        k.seekOutput(0);
      } else if (e.key === "End") {
        k.seekOutput(k.total);
      }
    };
    const up = (e: KeyboardEvent) => e.key === "\\" && setCompare(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [history]);

  // ---- export ----
  const summary = summarize([file], conversion.jobs);
  const exporting = summary.active > 0;
  const finished = summary.total > 0 && summary.active === 0 && summary.done > 0;
  const failed = conversion.jobs[file.id]?.status === "failed" ? conversion.jobs[file.id]?.error : undefined;
  const targets = audioMain ? audioTargets : videoTargets;
  const chosen = targets.find((t) => t.id === target) ?? targets[0];
  const audioOnly = audioMain || !["mp4", "mp4-hevc", "webm", "mov", "gif"].includes(target);
  const muted = recipe.volume === 0;
  const trackSound = clips.some((c) => c.volume > 0);
  const exportBlocked = (audioOnly && muted && !trackSound) || duration === 0;

  /** Track clips for the export, text blocks drawn to PNG and handed to the app first. */
  const [preparing, setPreparing] = useState(false);
  const exportClips = async (): Promise<ExportClip[]> => {
    const base = toExportClips(clips, total);
    if (audioOnly) return base;
    await document.fonts?.ready;
    const texts: ExportClip[] = [];
    for (const c of clips) {
      if (!c.text || !c.rect || !c.text.content.trim() || c.at >= total - MIN_PART) continue;
      const image = await addTextImage(await textPng(drawText(c.text, c.rect.width, frameAspect).canvas));
      texts.push({ fileId: image.id, kind: "image", lane: c.lane, at: c.at, start: 0, end: clipLength(c), volume: 0, rect: c.rect, motion: c.text.motion ?? "fade" });
    }
    return [...base, ...texts];
  };
  const exportVideo = async () => {
    setPreparing(true);
    try {
      await conversion.startVideo(
        file.id,
        forExport(recipe, duration),
        await exportClips(),
        target,
        quality,
        framing.kind === "original" || audioOnly ? "-edited" : nameSuffix(framing),
      );
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreparing(false);
    }
  };

  // ---- handing work to the other editors ----
  const [linkBusy, setLinkBusy] = useState<"frame" | "sound" | "use" | null>(null);
  const [linkProgress, setLinkProgress] = useState(0);
  const [linkError, setLinkError] = useState<string | null>(null);
  const runLink = async (kind: "frame" | "sound" | "use", work: () => Promise<void>) => {
    setLinkBusy(kind);
    setLinkProgress(0);
    setLinkError(null);
    try {
      await work();
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkBusy(null);
    }
  };
  /** The source time of the main video's picture under the playhead. */
  const sourceTimeAt = (o: number) => {
    if (!parts.length) return 0;
    const { index, into } = partAtOutput(parts, Math.max(0, Math.min(o, mainTotal - 0.02)), ov);
    const sp = parts[index];
    return sp.start + into * speedOf(sp);
  };
  const editFrame = () => onEditFrame && runLink("frame", async () => onEditFrame(await grabFrame(file.id, sourceTimeAt(out))));
  /** The edit's whole sound as it plays (cuts, speed, tracks, effects), in output time. */
  const renderSound = () =>
    renderForEditor(file.id, forExport(recipe, duration), toExportClips(clips, total), "wav", "24bit", setLinkProgress);
  const editSound = () => onEditSound && runLink("sound", async () => onEditSound(await renderSound()));
  const sendBack = () => onUseInVideo && runLink("use", async () => onUseInVideo(await renderSound()));
  const noSound = muted && !trackSound;

  const framingLabel = useMemo(() => {
    if (framing.kind === "original") return "Original frame";
    if (framing.kind === "free") return "Free crop";
    const p = platforms.find((x) => x.id === framing.platformId);
    const s = p?.presets.find((x) => x.id === framing.presetId);
    return p && s ? `${p.name} · ${s.label}` : "";
  }, [framing]);

  const src = source === "proxy" ? mediaUrl(file.id, true) : source === "original" ? mediaUrl(file.id) : "";
  const clipSrc = (c: TrackClip) => (proxied[c.fileId] === "ready" ? mediaUrl(c.fileId, true) : mediaUrl(c.fileId));
  const registerClip = (id: string) => (el: HTMLMediaElement | null) => {
    if (el) clipEls.current.set(id, el);
    else clipEls.current.delete(id);
  };
  const trackCount = new Set(clips.map((c) => `${c.kind}${c.lane}`)).size;

  return (
    <section className="studio video-studio">
      <header className="studio-bar">
        <span />
        <div className="studio-title">
          <span className="studio-name">{file.name}</span>
          <span className="studio-sub">
            {duration > 0 && (Math.abs(total - duration) > 0.05 ? `${clock(duration)} → ${clock(total)} · ` : `${clock(duration)} · `)}
            {trackCount > 0 && `${trackCount + 1} tracks · `}
            {!audioMain && framingLabel}
            {projectName && <span className="project-name"> · {projectName.replace(/\.mpegio$/i, "")}{dirty ? " — edited" : " — saved"}</span>}
            {restored && restored.missing > 0 && <span className="save-error"> · {restored.missing} track file{restored.missing === 1 ? "" : "s"} missing (moved or deleted)</span>}
            {saveError && <span className="save-error"> · {saveError}</span>}
            {linkBusy === "frame" && <span className="link-busy"> · Grabbing the frame…</span>}
            {linkBusy === "sound" && <span className="link-busy"> · Preparing the sound… {Math.round(linkProgress * 100)}%</span>}
            {linkError && <span className="save-error"> · {linkError}</span>}
          </span>
        </div>
        <div className="studio-tools">
          {audioMain && onUseInVideo && (
            <button
              className="chip small use-in-video"
              disabled={!duration || noSound || linkBusy !== null}
              title={`Replace the sound of “${linkedVideo}” with this mix`}
              onClick={() => void sendBack()}
            >
              <Film size={14} />
              {linkBusy === "use" ? `Rendering… ${Math.round(linkProgress * 100)}%` : "Use in video"}
            </button>
          )}
          {!audioMain && onEditFrame && (
            <button
              className="icon-tool"
              aria-label="Edit this frame as a photo"
              title="Edit this frame in the photo editor (full size)"
              disabled={!duration || linkBusy !== null}
              data-busy={linkBusy === "frame" || undefined}
              onClick={() => void editFrame()}
            >
              <ImagePlus size={16} />
            </button>
          )}
          {!audioMain && onEditSound && (
            <button
              className="icon-tool"
              aria-label="Edit the sound"
              title={noSound ? "This edit has no sound" : "Edit the sound in the audio editor — the whole edit's sound, as it plays"}
              disabled={!duration || noSound || linkBusy !== null}
              data-busy={linkBusy === "sound" || undefined}
              onClick={() => void editSound()}
            >
              <AudioLines size={16} />
            </button>
          )}
          <span className="tool-gap" aria-hidden />
          <button
            className="icon-tool save-tool"
            aria-label="Save project"
            title={shortcut(projectName ? "Save project (Ctrl+S) · Save as: Ctrl+Shift+S" : "Save as a project (Ctrl+S)")}
            data-dirty={dirty || !projectName || undefined}
            onClick={() => void save()}
          >
            <Save size={16} />
          </button>
          <button
            className="icon-tool"
            aria-label={panelOpen ? "Hide the side panel" : "Show the side panel"}
            title={panelOpen ? "More room: hide the side panel" : "Show the side panel"}
            aria-pressed={!panelOpen}
            onClick={() => setPanelOpen((o) => !o)}
          >
            {panelOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
          </button>
        </div>
      </header>

      <div className="studio-main" data-panel={panelOpen ? "open" : "closed"}>
        <div ref={stageRef} className="studio-stage video-stage">
          <AnimatePresence>
            {compare && (
              <motion.span className="compare-badge" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                Original
              </motion.span>
            )}
          </AnimatePresence>
          {audioMain ? (
            <AudioStage
              name={file.name}
              peaks={mainPeaks}
              parts={parts}
              duration={duration}
              mainTotal={mainTotal}
              total={total}
              out={out}
              level={1 - veil}
              failed={source === "failed"}
              onSeek={seekOutput}
              onTogglePlay={togglePlay}
            />
          ) : (
          <Viewer
            videoRef={videoRef as React.RefObject<HTMLVideoElement | null>}
            src={src}
            size={size}
            recipe={recipe}
            aspect={lockedAspect(framing)}
            veil={veil}
            veilWhite={veilWhite.current}
            source={source}
            onMetadata={onMetadata}
            onError={() => void switchToProxy()}
            onCrop={setCrop}
            onTogglePlay={togglePlay}
            theater={theater}
            theaterControls={
              <TheaterBar
                playing={playing}
                time={outTime}
                total={total}
                onTogglePlay={togglePlay}
                onSeek={seekOutput}
                onExit={() => toggleTheater(false)}
              />
            }
            look={compare ? NEUTRAL_LOOK : recipe.look}
            mainHidden={total > mainTotal + 0.001 && out >= mainTotal - 0.001}
            pip={
              selectedClip?.kind === "video" && selectedClip.rect
                ? {
                    rect: selectedClip.rect,
                    heightOf: (w: number) => pipHeight(selectedClip, w),
                    onChange: (rect: ClipRect, commit: boolean) => setClipRect(selectedClip.id, rect, commit),
                    zone: showZone ? zone : null,
                  }
                : null
            }
            guide={zone && showZone ? { zone, outside: textOutside } : null}
            overlays={clips
              .filter((c) => c.kind === "video")
              .sort((a, b) => a.lane - b.lane)
              .map((c) => {
                if (c.text && c.rect) {
                  const into = out - c.at;
                  const len = clipLength(c);
                  const inside = into >= 0 && into < len && out < total;
                  // While editing (paused, selected) the text shows in full; playing shows its motion.
                  const m = !playing && selectedClip?.id === c.id ? { opacity: 1, dy: 0, scale: 1 } : textMotion(c.text.motion ?? "fade", into, len);
                  return (
                    <img
                      key={c.id}
                      className="text-layer"
                      src={textRender(c).url}
                      alt=""
                      draggable={false}
                      style={{
                        left: `${c.rect.x * 100}%`,
                        top: `${(c.rect.y + m.dy) * 100}%`,
                        width: `${c.rect.width * 100}%`,
                        opacity: inside ? m.opacity : 0,
                        transform: m.scale !== 1 ? `scale(${m.scale})` : undefined,
                      }}
                    />
                  );
                }
                return (
                <video
                  key={c.id}
                  ref={registerClip(c.id)}
                  src={clipSrc(c)}
                  preload="auto"
                  playsInline
                  className={c.rect ? "pip" : undefined}
                  onError={() => void proxyTrack(c.fileId)}
                  style={
                    c.rect
                      ? {
                          opacity: 0,
                          left: `${c.rect.x * 100}%`,
                          top: `${c.rect.y * 100}%`,
                          width: `${c.rect.width * 100}%`,
                          height: `${pipHeight(c, c.rect.width) * 100}%`,
                          borderRadius: c.rect.radius
                            ? `${c.rect.radius * 100}% / ${((c.rect.radius * c.rect.width * frameAspect) / pipHeight(c, c.rect.width)) * 100}%`
                            : undefined,
                        }
                      : { opacity: 0 }
                  }
                />
                );
              })}
          />
          )}
          <div hidden>
            {audioMain && (
              <audio ref={videoRef as React.RefObject<HTMLAudioElement | null>} src={src} crossOrigin="anonymous" preload="auto" onLoadedMetadata={onMetadata} onError={() => setSource("failed")} />
            )}
            {clips
              .filter((c) => c.kind === "audio")
              .map((c) => (
                <audio key={c.id} ref={registerClip(c.id)} src={clipSrc(c)} preload="auto" />
              ))}
          </div>

          <div className="stage-splitter" role="separator" aria-orientation="horizontal" title="Drag to resize the timeline" onPointerDown={resizeTimeline} onDoubleClick={() => { setTimelineHeight(null); localStorage.removeItem("mpegio.timelineHeight"); }} />

          <div className="transport">
            <button className="transport-play" aria-label={playing ? "Pause" : "Play"} title="Play / pause (Space)" onClick={togglePlay} disabled={!duration}>
              {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
            </button>
            <button className="icon-tool" aria-label="To start" title="To start (Home)" onClick={() => seekOutput(0)} disabled={!duration}>
              <SkipBack size={15} />
            </button>
            <span className="transport-time">
              <strong>{clock(outTime, true)}</strong>
              <span> / {clock(total, true)}</span>
            </span>
            <span className="transport-spacer" />
            <button className="chip small tool-chip" aria-label="Undo" title={shortcut("Undo (Ctrl+Z)")} disabled={!history.canUndo} onClick={history.undo}>
              <Undo2 size={14} />
            </button>
            <button className="chip small tool-chip" aria-label="Redo" title={shortcut("Redo (Ctrl+Shift+Z)")} disabled={!history.canRedo} onClick={history.redo}>
              <Redo2 size={14} />
            </button>
            {!audioMain && (
              <button
                className="chip small tool-chip"
                aria-label="Hold to compare with the original"
                title="Hold to see it without the look and effects (\\)"
                aria-pressed={compare}
                onPointerDown={() => setCompare(true)}
                onPointerUp={() => setCompare(false)}
                onPointerLeave={() => setCompare(false)}
              >
                <SplitSquareHorizontal size={14} />
              </button>
            )}
            {!audioMain && zone && (
              <button
                className="chip small tool-chip"
                aria-label="Safe zone"
                title="Safe zone: what the app’s own buttons and caption leave free (only a guide, never exported)"
                aria-pressed={showZone}
                onClick={() => setShowZone((on) => !on)}
              >
                <Smartphone size={14} />
              </button>
            )}
            {!audioMain && (
              <button className="chip small tool-chip" aria-label="Full screen" title="Watch full screen (F)" onClick={() => toggleTheater(true)} disabled={!duration}>
                <Maximize2 size={14} />
              </button>
            )}
            <span className="transport-divider" />
            <button className="chip small" onClick={split} disabled={!duration} title="Split at the playhead (S)">
              <Scissors size={13} /> Split
            </button>
            <button
              className="chip small"
              onClick={removeSelected}
              disabled={!selectedClip && parts.length < 2}
              title="Remove the selected part or clip (Delete)"
            >
              <Trash2 size={13} /> Delete
            </button>
            <span className="transport-divider" />
            {!audioMain && <button className="chip small add-chip" onClick={() => addLane("video")} disabled={!duration} title="New video track above (then choose a file for it)">
              <Plus size={12} strokeWidth={2.4} /> <Film size={13} /> Video
            </button>}
            <button className="chip small add-chip" onClick={() => addLane("audio")} disabled={!duration} title="New audio track below (then choose a file for it)">
              <Plus size={12} strokeWidth={2.4} /> <Music2 size={13} /> Audio
            </button>
            <button
              className="chip small add-chip record-chip"
              data-recording={recording ? true : undefined}
              onClick={() => (recording ? stopRecording() : void startRecording())}
              disabled={!duration}
              title={recording ? "Stop recording" : "Record a voice-over from the playhead (the edit plays along — use headphones)"}
            >
              {recording ? <Square size={11} fill="currentColor" /> : <Mic size={13} />} {recording ? clock(recordClock) : "Record"}
            </button>
            {!audioMain && (
              <button className="chip small add-chip" onClick={addText} disabled={!duration} title="Text at the playhead (on a track above the picture)">
                <Plus size={12} strokeWidth={2.4} /> <Type size={13} /> Text
              </button>
            )}
          </div>

          <VideoTimeline
            overlap={ov}
            active={active}
            height={timelineHeight}
            mainKind={audioMain ? "audio" : "video"}
            mainPeaks={mainPeaks}
            total={total}
            duration={duration}
            parts={parts}
            clips={clips}
            lanes={lanes}
            time={outTime}
            playing={playing}
            selection={selection}
            mainStrip={strip}
            strips={strip ? { ...strips, [file.id]: strip } : strips}
            peaks={peaks}
            onSeek={seekOutput}
            onSelect={setSelection}
            onParts={setParts}
            onClips={setClips}
            onScrubSource={seekSource}
            onAddToLane={(l) => void addToLane(l)}
            onRemoveLane={removeLane}
            onDetachPart={detachPart}
          />
        </div>

        <aside className="studio-panel">
          <div className={`panel-tabs ${audioMain ? "" : "four"}`} role="tablist">
            {(audioMain ? (["cut", "sound"] as const) : (["cut", "frame", "look", "sound"] as const)).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} className="panel-tab" onClick={() => setTab(t)}>
                {tab === t && <motion.span layoutId="video-panel-pill" className="panel-pill" transition={spring.snappy} />}
                <span className="panel-tab-label">{{ cut: "Edit", frame: "Frame", look: "Look", sound: "Sound" }[t]}</span>
              </button>
            ))}
          </div>

          <div className="panel-body">
            {tab === "cut" &&
              (selectedClip?.text ? (
                <section className="slider-group panel-section">
                  <SectionHead
                    title={selectedClip.name === "Caption" ? "Caption" : "Text"}
                    meta={`${clock(selectedClip.at, true)} · ${clock(clipLength(selectedClip), true)}`}
                    hint="Drag the text in the preview to move it; pull its corner to make the box wider. On the timeline, drag the clip to change when it shows, its edges to change how long."
                  />
                  <textarea
                    className="text-input"
                    rows={3}
                    maxLength={TEXT_LENGTH}
                    value={selectedClip.text.content}
                    placeholder="Type your text"
                    onChange={(e) => setText(selectedClip.id, { content: e.target.value }, false)}
                    onBlur={() => setText(selectedClip.id, {}, true)}
                  />
                  <FontPicker fonts={textFonts} value={selectedClip.text.font ?? "geist"} onChoose={(font) => setText(selectedClip.id, { font }, true)} />
                  <div className="text-looks" role="radiogroup" aria-label="Style">
                    {(["shadow", "box", "outline", "plain"] as const).map((l) => (
                      <button key={l} role="radio" aria-checked={selectedClip.text!.look === l} className="chip small" onClick={() => setText(selectedClip.id, { look: l }, true)}>
                        {{ shadow: "Shadow", box: "Box", outline: "Outline", plain: "Plain" }[l]}
                      </button>
                    ))}
                  </div>
                  <Slider
                    label="Size"
                    unit="level"
                    min={TEXT_SIZE.min}
                    max={TEXT_SIZE.max}
                    step={0.0025}
                    neutral={TEXT_DEFAULT.size}
                    value={selectedClip.text.size}
                    onChange={(v, c) => setText(selectedClip.id, { size: v }, c)}
                  />
                  <div className="text-row">
                    <div className="text-weights" role="radiogroup" aria-label="Weight">
                      {([400, 600, 800] as const).map((w) => (
                        <button key={w} role="radio" aria-checked={selectedClip.text!.weight === w} className="chip small" style={{ fontWeight: w }} onClick={() => setText(selectedClip.id, { weight: w }, true)}>
                          Aa
                        </button>
                      ))}
                    </div>
                    <button
                      className="chip small icon"
                      aria-pressed={Boolean(selectedClip.text.italic)}
                      aria-label="Italic"
                      title="Italic"
                      onClick={() => setText(selectedClip.id, { italic: !selectedClip.text!.italic }, true)}
                    >
                      <Italic size={14} />
                    </button>
                    <div className="text-aligns" role="radiogroup" aria-label="Alignment">
                      {(["left", "center", "right"] as const).map((a) => (
                        <button key={a} role="radio" aria-checked={selectedClip.text!.align === a} className="chip small icon" aria-label={`Align ${a}`} onClick={() => setText(selectedClip.id, { align: a }, true)}>
                          {a === "left" ? <AlignLeft size={14} /> : a === "center" ? <AlignCenter size={14} /> : <AlignRight size={14} />}
                        </button>
                      ))}
                    </div>
                  </div>
                  <SwatchRow
                    label="Text colour"
                    colors={TEXT_COLORS}
                    value={selectedClip.text.color}
                    onPick={(color, commit) => color && setText(selectedClip.id, { color }, commit)}
                  />
                  {selectedClip.text.look !== "plain" && (
                    <div className="accent-row">
                      <span className="accent-label">{{ box: "Box", outline: "Outline", shadow: "Shadow" }[selectedClip.text.look]}</span>
                      <SwatchRow
                        label={`${{ box: "Box", outline: "Outline", shadow: "Shadow" }[selectedClip.text.look]} colour`}
                        colors={ACCENT_COLORS}
                        value={selectedClip.text.accent}
                        auto
                        onPick={(accent, commit) => setText(selectedClip.id, { accent }, commit)}
                      />
                    </div>
                  )}
                  <div className="text-motions" role="radiogroup" aria-label="Animation">
                    {TEXT_MOTIONS.map((m) => (
                      <button
                        key={m.id}
                        role="radio"
                        aria-checked={(selectedClip.text!.motion ?? "fade") === m.id}
                        className="chip small"
                        title={{ fade: "Fades in and out", rise: "Rises into place", drop: "Drops in from above", pop: "Pops in", none: "Just appears" }[m.id]}
                        onClick={() => setText(selectedClip.id, { motion: m.id }, true)}
                      >
                        <span className={`motion-glyph ${m.id}`} aria-hidden />
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <div className="text-places" role="group" aria-label="Place">
                    {(["top", "middle", "bottom"] as const).map((p) => (
                      <button key={p} className="chip small" onClick={() => placeText(selectedClip, p)}>
                        {{ top: "Top", middle: "Middle", bottom: "Bottom" }[p]}
                      </button>
                    ))}
                  </div>
                  <Slider
                    label="Box width"
                    unit="level"
                    min={0.2}
                    max={1}
                    neutral={0.8}
                    value={selectedClip.rect?.width ?? 0.8}
                    onChange={(w, commit) => {
                      const r = selectedClip.rect ?? { x: 0.1, y: 0.7, width: 0.8 };
                      setClipRect(selectedClip.id, { x: Math.min(r.x, Math.max(0, 1 - w)), y: r.y, width: w }, commit);
                    }}
                  />
                  <div className="cut-actions">
                    <button className="chip" onClick={split}>
                      Split <kbd>S</kbd>
                    </button>
                    <button className="chip" onClick={removeSelected}>
                      Delete <kbd>Del</kbd>
                    </button>
                  </div>
                </section>
              ) : selectedClip ? (
                <div className="slider-group">
                  <SectionHead
                    title={selectedClip.kind === "video" ? `Video track V${selectedClip.lane}` : `Audio track A${selectedClip.lane}`}
                    meta={`${clock(selectedClip.at, true)} · ${clock(selectedClip.end - selectedClip.start, true)}`}
                    hint={
                      selectedClip.kind === "video"
                        ? "Starts at the first time and lasts the second. Fill frame covers the main video while it plays; picture in picture shows it in a window — drag the window in the preview, pull its corner to resize."
                        : "Starts at the first time and lasts the second. Drag it on the timeline to move it; drag its edges to trim."
                    }
                  />
                  <p className="clip-title" title={selectedClip.name}>
                    {selectedClip.kind === "video" ? <Film size={14} /> : <Music2 size={14} />}
                    <span>{selectedClip.name}</span>
                  </p>
                  {selectedClip.kind === "video" && (
                    <div className="pip-controls">
                      <div className="framing-row">
                        <button className="chip" aria-pressed={!selectedClip.rect} onClick={() => setClipRect(selectedClip.id, null, true)}>
                          Fill frame
                        </button>
                        <button className="chip" aria-pressed={Boolean(selectedClip.rect)} onClick={() => !selectedClip.rect && placeWindow(selectedClip, "br", 0.35)}>
                          Picture in picture
                        </button>
                      </div>
                      {selectedClip.rect && (
                        <>
                          <Slider
                            label="Size"
                            unit="level"
                            min={0.15}
                            max={1}
                            neutral={0.35}
                            value={selectedClip.rect.width}
                            onChange={(w, commit) => {
                              const r = selectedClip.rect!;
                              const h = pipHeight(selectedClip, w);
                              setClipRect(selectedClip.id, { ...r, x: Math.min(r.x, Math.max(0, 1 - w)), y: Math.min(r.y, Math.max(0, 1 - h)), width: w }, commit);
                            }}
                          />
                          <Slider
                            label="Corners"
                            unit="level"
                            min={0}
                            max={0.25}
                            step={0.005}
                            value={selectedClip.rect.radius ?? 0}
                            onChange={(radius, commit) => setClipRect(selectedClip.id, { ...selectedClip.rect!, radius }, commit)}
                          />
                          <div className="pip-places" role="group" aria-label="Place the window">
                            {(["tl", "tr", "c", "bl", "br"] as const).map((p) => (
                              <button key={p} className="pip-place" data-place={p} title={{ tl: "Top left", tr: "Top right", c: "Center", bl: "Bottom left", br: "Bottom right" }[p]} onClick={() => placeWindow(selectedClip, p)}>
                                <span />
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  <Slider
                    label="Volume"
                    unit="level"
                    min={0}
                    max={1}
                    neutral={1}
                    value={selectedClip.volume}
                    onChange={(v, c) => setClips(clips.map((x) => (x.id === selectedClip.id ? { ...x, volume: v } : x)), c)}
                  />
                  <Slider
                    label="Fade in"
                    unit="s"
                    min={0}
                    max={Math.max(0.1, Math.min(5, clipLength(selectedClip) / 2))}
                    step={0.1}
                    value={selectedClip.fadeIn ?? 0}
                    onChange={(v, c) => setClips(clips.map((x) => (x.id === selectedClip.id ? { ...x, fadeIn: v } : x)), c)}
                  />
                  <Slider
                    label="Fade out"
                    unit="s"
                    min={0}
                    max={Math.max(0.1, Math.min(5, clipLength(selectedClip) / 2))}
                    step={0.1}
                    value={selectedClip.fadeOut ?? 0}
                    onChange={(v, c) => setClips(clips.map((x) => (x.id === selectedClip.id ? { ...x, fadeOut: v } : x)), c)}
                  />
                  <p className="panel-note">
                    {selectedClip.kind === "video"
                      ? "Fades the picture and sound. Overlap two clips on different tracks for a crossfade."
                      : "Overlap two clips on different tracks, one fading out and the other in, for a crossfade."}
                  </p>
                  <div className="cut-actions">
                    <button className="chip" onClick={split}>
                      Split <kbd>S</kbd>
                    </button>
                    <button className="chip" onClick={removeSelected}>
                      Delete <kbd>Del</kbd>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <section className="slider-group panel-section">
                    <SectionHead
                      title={audioMain ? "Main audio" : "Main video"}
                      meta={parts.length === 0 ? undefined : parts.length === 1 ? "1 part" : `${parts.length} parts`}
                      hint={
                        <>
                          Drag a part’s edges on the timeline to trim it. <b>Split</b> at the playhead, then <b>Remove</b> the piece you
                          don’t need. Parts play back to back — drag one to move it.
                        </>
                      }
                    />
                    <div className="cut-actions">
                      <button className="chip" onClick={() => setEdge("start")} disabled={!duration} title="The part starts at the playhead (I)">
                        Start here <kbd>I</kbd>
                      </button>
                      <button className="chip" onClick={() => setEdge("end")} disabled={!duration} title="The part ends at the playhead (O)">
                        End here <kbd>O</kbd>
                      </button>
                      <button className="chip" onClick={split} disabled={!duration} title="Split at the playhead (S)">
                        Split <kbd>S</kbd>
                      </button>
                      <button className="chip" onClick={removeSelected} disabled={parts.length < 2} title={parts.length < 2 ? "Split first: the only part can’t be removed" : "Remove the selected part (Del)"}>
                        Remove <kbd>Del</kbd>
                      </button>
                    </div>
                  </section>
                  {selectedPart && (
                    <section className="slider-group panel-section">
                      <SectionHead
                        title="Speed"
                        meta={parts.length > 1 ? `part ${parts.indexOf(selectedPart) + 1}` : undefined}
                        hint={audioMain ? "How fast the selected part plays. The sound keeps its pitch." : "How fast the selected part plays. Its sound speeds up too, keeping its pitch."}
                      />
                      <div className="speed-chips" role="radiogroup" aria-label="Speed">
                        {[0.25, 0.5, 1, 1.5, 2, 4].map((v) => (
                          <button key={v} role="radio" aria-checked={Math.abs(speedOf(selectedPart) - v) < 1e-3} className="chip small" onClick={() => setPartSpeed(v, true)}>
                            {v}×
                          </button>
                        ))}
                      </div>
                      <Slider label="Exact" unit="x" min={0.25} max={4} step={0.05} neutral={1} value={speedOf(selectedPart)} onChange={(v, c) => setPartSpeed(v, c)} />
                    </section>
                  )}
                  {parts.length > 1 && (
                    <section className="slider-group panel-section">
                      <SectionHead
                        title="Between parts"
                        hint={
                          overlapping(recipe.transition)
                            ? "The next part comes in over the end of the last one (picture and sound), so the video gets a little shorter at every cut. The preview hints at it; the export shows it in full."
                            : "A dip to black or white at every cut: the end of one part fades out and the next fades in, with the sound. The length of the video stays the same."
                        }
                      />
                      <div className="text-places" role="radiogroup" aria-label="Transition">
                        {(["none", "crossfade", "slide", "zoom", "black", "white"] as const).map((k) => (
                          <button key={k} role="radio" aria-checked={recipe.transition.kind === k} className="chip small" onClick={() => setRecipe({ transition: { ...recipe.transition, kind: k } }, true)}>
                            {{ none: "Cut", crossfade: "Crossfade", slide: "Slide", zoom: "Zoom", black: "To black", white: "To white" }[k]}
                          </button>
                        ))}
                      </div>
                      {recipe.transition.kind !== "none" && (
                        <Slider
                          label="Duration"
                          unit="s"
                          min={0.1}
                          max={2}
                          step={0.1}
                          neutral={NO_TRANSITION.duration}
                          value={recipe.transition.duration}
                          onChange={(v, c) => setRecipe({ transition: { ...recipe.transition, duration: v } }, c)}
                        />
                      )}
                    </section>
                  )}
                  <section className="slider-group panel-section">
                    <SectionHead
                      title="Tracks"
                      meta={trackCount > 0 ? `${trackCount} added` : undefined}
                      hint={
                        audioMain
                          ? "Add a track, then choose music, a voice-over or effects for it. Clips snap to the playhead and to each other."
                          : "Add a track, then choose a file for it: a video over the main one (full frame or picture in picture), or music and a voice-over. Clips snap to the playhead and to each other."
                      }
                    />
                    <div className="cut-actions">
                      {!audioMain && (
                        <button className="chip add-track" onClick={() => addLane("video")} disabled={!duration}>
                          <Plus size={13} /> <Film size={13} /> Video
                        </button>
                      )}
                      <button className="chip add-track" onClick={() => addLane("audio")} disabled={!duration}>
                        <Plus size={13} /> <Music2 size={13} /> Audio
                      </button>
                      {!audioMain && (
                        <>
                          <button className="chip add-track" onClick={addText} disabled={!duration}>
                            <Plus size={13} /> <Type size={13} /> Text
                          </button>
                          <button className="chip add-track" onClick={() => void importCaptions()} disabled={!duration || !isTauri} title="Captions from a subtitle file (.srt, .vtt)">
                            <Captions size={13} /> Captions
                          </button>
                        </>
                      )}
                    </div>
                    {captionNote && <p className="panel-note">{captionNote}</p>}
                  </section>
                  <section className="slider-group panel-section">
                    <SectionHead title="Fades" hint={audioMain ? "The whole mix fades in at the start and out at the end." : "From black at the start and to black at the end — the sound fades with the picture."} />
                    <Slider label="In" unit="s" min={0} max={5} step={0.1} value={recipe.fadeIn} onChange={(v, c) => setRecipe({ fadeIn: v }, c)} />
                    <Slider label="Out" unit="s" min={0} max={5} step={0.1} value={recipe.fadeOut} onChange={(v, c) => setRecipe({ fadeOut: v }, c)} />
                  </section>
                </>
              ))}

            {tab === "frame" && (
              <>
                <FramingPicker framing={framing} onChoose={chooseFraming} />
                {recipe.size && (
                  <section className="slider-group canvas-fit">
                    <SectionHead
                      title="Fit"
                      hint="Crop cuts the video to the preset’s shape. Blur and Black keep all of it, on a blurred copy of itself or on black, at the preset’s full size."
                    />
                    <div className="canvas-modes" role="radiogroup" aria-label="How the video fits the frame">
                      {([null, "blur", "black"] as const).map((b) => (
                        <button key={b ?? "crop"} role="radio" className="chip small" aria-checked={(recipe.canvas?.background ?? null) === b} onClick={() => setBackground(b)}>
                          <span className="fit-glyph" data-fit={b ?? "crop"} aria-hidden />
                          {b === "blur" ? "Blur" : b === "black" ? "Black" : "Crop"}
                        </button>
                      ))}
                    </div>
                    {smallCrop && (
                      <p className="panel-note">
                        This video is small: it exports at {smallCrop.w}×{smallCrop.h}. Blur or Black give the full {recipe.size.width}×{recipe.size.height}.
                      </p>
                    )}
                    {recipe.canvas && size && (
                      <>
                        <Slider
                          label="Video size"
                          unit="zoom"
                          min={Math.log2(CANVAS_SCALE.min)}
                          max={Math.log2(CANVAS_SCALE.max)}
                          step={0.02}
                          value={Math.log2(recipe.canvas.scale)}
                          onChange={(v, c) => setScale(2 ** v, c)}
                        />
                        <div className="canvas-sizes">
                          <button className="chip small" aria-pressed={Math.abs(recipe.canvas.scale - 1) < 0.005} onClick={() => setScale(1, true)}>
                            Whole video
                          </button>
                          <button
                            className="chip small"
                            aria-pressed={Math.abs(recipe.canvas.scale - fillScale(rotatedSize(size, recipe.rotate), recipe.size)) < 0.005}
                            onClick={() => recipe.size && setScale(fillScale(rotatedSize(size, recipe.rotate), recipe.size), true)}
                          >
                            Fill frame
                          </button>
                        </div>
                        <Slider
                          label="Corners"
                          unit="level"
                          min={CANVAS_RADIUS.min}
                          max={CANVAS_RADIUS.max}
                          step={0.005}
                          value={recipe.canvas.radius}
                          onChange={(radius, c) => recipe.canvas && setRecipe({ canvas: { ...recipe.canvas, radius } }, c)}
                        />
                      </>
                    )}
                  </section>
                )}
                <div className="transform-row">
                  <button className="icon-tool labeled" onClick={() => rotate(-90)} title="Rotate left">
                    <RotateCcw size={16} />
                  </button>
                  <button className="icon-tool labeled" onClick={() => rotate(90)} title="Rotate right">
                    <RotateCw size={16} />
                  </button>
                  <button className="icon-tool labeled" aria-pressed={recipe.flipH} onClick={() => flip("flipH")} title="Flip horizontally">
                    <FlipHorizontal2 size={16} />
                  </button>
                  <button className="icon-tool labeled" aria-pressed={recipe.flipV} onClick={() => flip("flipV")} title="Flip vertically">
                    <FlipVertical2 size={16} />
                  </button>
                </div>
              </>
            )}

            {tab === "look" && (
              <>
                <div className="slider-group">
                  <SectionHead title="Looks" hint="A starting point for the colour: pick one, then fine-tune below. The look covers the whole picture, tracks included." />
                  <div className="look-grid">
                    {LOOKS.map((p) => {
                      const preset: Look = { ...NEUTRAL_LOOK, ...p.look };
                      const on = (Object.keys(NEUTRAL_LOOK) as (keyof Look)[]).every((k) => Math.abs(recipe.look[k] - preset[k]) < 1e-3);
                      return (
                        <button key={p.id} className="look-chip" aria-pressed={on} onClick={() => setRecipe({ look: preset }, true)}>
                          <LookFilter id={`look-thumb-${p.id}`} look={preset} width={86} />
                          <span className="look-thumb" style={{ filter: `url(#look-thumb-${p.id})` }}>
                            {thumb ? <img src={thumb} alt="" draggable={false} /> : <span className="look-swatch" />}
                            {preset.vignette > 0 && <span className="look-vignette" style={vignetteStyle(preset.vignette) ?? undefined} />}
                          </span>
                          <span>{p.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="slider-group">
                  <SectionHead title="Light & colour" />
                  <Slider label="Brightness" unit="pct" min={0.5} max={1.5} neutral={1} value={recipe.look.brightness} onChange={(v, c) => setLook({ brightness: v }, c)} />
                  <Slider label="Contrast" unit="pct" min={0.5} max={1.5} neutral={1} value={recipe.look.contrast} onChange={(v, c) => setLook({ contrast: v }, c)} />
                  <Slider label="Saturation" unit="pct" min={0} max={2} neutral={1} value={recipe.look.saturation} onChange={(v, c) => setLook({ saturation: v }, c)} />
                  <Slider label="Warmth" unit="pct" min={-1} max={1} value={recipe.look.warmth} onChange={(v, c) => setLook({ warmth: v }, c)} />
                  <Slider label="Sepia" unit="level" min={0} max={1} value={recipe.look.sepia} onChange={(v, c) => setLook({ sepia: v }, c)} />
                </div>
                <div className="slider-group">
                  <SectionHead title="Effects" hint="Lens distortion: right bulges the picture (barrel), left pinches it." />
                  <Slider label="Film grain" unit="level" min={0} max={1} value={recipe.look.grain} onChange={(v, c) => setLook({ grain: v }, c)} />
                  <Slider label="Chromatic aberration" unit="level" min={0} max={1} value={recipe.look.chroma} onChange={(v, c) => setLook({ chroma: v }, c)} />
                  <Slider label="Lens distortion" unit="pct" min={-1} max={1} value={recipe.look.lens} onChange={(v, c) => setLook({ lens: v }, c)} />
                  <Slider label="Vignette" unit="level" min={0} max={1} value={recipe.look.vignette} onChange={(v, c) => setLook({ vignette: v }, c)} />
                  <Slider label="Blur" unit="level" min={0} max={1} value={recipe.look.blur} onChange={(v, c) => setLook({ blur: v }, c)} />
                  <button className="link quiet reset" disabled={lookIsNeutral(recipe.look)} onClick={() => setRecipe({ look: NEUTRAL_LOOK }, true)}>
                    Reset look
                  </button>
                </div>
              </>
            )}

            {tab === "sound" && (
              <div className="slider-group">
                <SectionHead
                  title={audioMain ? "Main audio" : "Main video sound"}
                  hint={clips.length > 0 ? "Each track clip has its own volume: select it on the timeline." : undefined}
                />
                <Slider label="Volume" unit="level" min={0} max={audioMain ? 2 : 1} neutral={1} value={recipe.volume} onChange={(v, c) => setRecipe({ volume: v }, c)} />
                {recipe.volume > 1 && <p className="panel-note">Above 100% is applied on export; the preview plays at most 100%.</p>}
                <button className="chip mute-chip" aria-pressed={muted} onClick={() => setRecipe({ volume: muted ? 1 : 0 }, true)}>
                  {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                  {muted ? "Sound off — only the audio tracks play" : "Turn sound off"}
                </button>
                <div className="sub-heading">
                  <SectionHead title="Loudness" hint="Brings the final mix to −14 LUFS, the level YouTube, Spotify and TikTok play at — no clipping. Applied on export." />
                </div>
                <label className="toggle normalize-toggle">
                  <input type="checkbox" checked={recipe.normalize} onChange={(e) => setRecipe({ normalize: e.target.checked }, true)} />
                  <span className="toggle-track" aria-hidden>
                    <span />
                  </span>
                  Even out loudness
                </label>
                <div className="sub-heading">
                  <SectionHead title="Voice & effects" hint="Clear voice cuts low rumble, lifts speech and evens out loud and quiet words. Noise reduction removes hiss and hum on export." />
                </div>
                <label className="toggle normalize-toggle">
                  <input type="checkbox" checked={recipe.audioFx.voice} onChange={(e) => setFx({ voice: e.target.checked }, true)} />
                  <span className="toggle-track" aria-hidden>
                    <span />
                  </span>
                  Clear voice
                </label>
                <Slider label="Noise reduction" unit="level" min={0} max={1} value={recipe.audioFx.denoise} onChange={(v, c) => setFx({ denoise: v }, c)} />
                {recipe.audioFx.denoise > 0 && <p className="panel-note">Hiss and hum removal is applied on export.</p>}
                <Slider label="Echo" unit="level" min={0} max={1} value={recipe.audioFx.echo} onChange={(v, c) => setFx({ echo: v }, c)} />
                <Slider label="Pitch" unit="st" min={-12} max={12} step={1} value={recipe.audioFx.pitch ?? 0} onChange={(v, c) => setFx({ pitch: Math.round(v) }, c)} />
                {(recipe.audioFx.pitch ?? 0) !== 0 && <p className="panel-note">Higher or lower without changing the speed — applied on export.</p>}
                <div className="sub-heading">
                  <SectionHead title="Equalizer" />
                </div>
                <Slider label="Bass" unit="db" min={-12} max={12} step={0.5} value={recipe.audioFx.bass} onChange={(v, c) => setFx({ bass: v }, c)} />
                <Slider label="Mid" unit="db" min={-12} max={12} step={0.5} value={recipe.audioFx.mid} onChange={(v, c) => setFx({ mid: v }, c)} />
                <Slider label="Treble" unit="db" min={-12} max={12} step={0.5} value={recipe.audioFx.treble} onChange={(v, c) => setFx({ treble: v }, c)} />
                <button className="link quiet reset" onClick={() => setRecipe({ audioFx: NEUTRAL_FX }, true)}>
                  Reset sound effects
                </button>
              </div>
            )}
          </div>

          <div className="panel-foot">
            <div className="export-grid" role="radiogroup" aria-label="Export format" style={{ "--cols": audioMain ? 4 : 5 } as React.CSSProperties}>
              {targets
                .filter((t) => audioMain || t.primary || t.id === "mp3")
                .map((t) => (
                  <button
                    key={t.id}
                    role="radio"
                    aria-checked={target === t.id}
                    className="chip small"
                    title={!audioMain && t.id === "mp3" ? "Only the sound, as MP3" : t.hint}
                    onClick={() => {
                      setTarget(t.id);
                      setQuality(t.qualities[0].id);
                    }}
                  >
                    {t.label}
                  </button>
                ))}
            </div>
            {chosen.qualities.length > 1 && (
              <div className="export-grid quality" role="radiogroup" aria-label="Quality" style={{ "--cols": chosen.qualities.length } as React.CSSProperties}>
                {chosen.qualities.map((q) => (
                  <button key={q.id} role="radio" aria-checked={quality === q.id} className="chip small ghost" onClick={() => setQuality(q.id)}>
                    {q.label}
                  </button>
                ))}
              </div>
            )}
            {failed && !exporting && <p className="export-error">{failed}</p>}
            {finished && !exporting ? (
              <div className="done-row">
                <button className="done-button wide" onClick={() => summary.revealJobId && revealOutput(summary.revealJobId)}>
                  <Check size={15} strokeWidth={2.4} /> Show in folder
                </button>
                <CopyFilesButton jobIds={summary.doneJobIds} />
              </div>
            ) : (
              <motion.button className="primary-button wide" whileTap={{ scale: 0.97 }} disabled={exporting || preparing || exportBlocked} onClick={() => void exportVideo()}>
                {preparing ? "Preparing text…" : exporting ? `Exporting… ${Math.round(summary.fraction * 100)}%` : audioOnly ? "Export sound" : "Export video"}
              </motion.button>
            )}
            {finished && !exporting && (
              <button className="link quiet" onClick={() => void exportVideo()}>
                Export again
              </button>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}

// ---------- viewer ----------

/** A row of colour swatches plus "any colour" (the picker). `auto` adds the default (null) first. */
function SwatchRow({
  label,
  colors,
  value,
  auto = false,
  onPick,
}: {
  label: string;
  colors: readonly string[];
  value: string | null;
  auto?: boolean;
  onPick: (color: string | null, commit: boolean) => void;
}) {
  const current = value?.toUpperCase() ?? null;
  const custom = current !== null && !colors.includes(current);
  return (
    <div className="text-colors" role="radiogroup" aria-label={label}>
      {auto && (
        <button role="radio" aria-checked={current === null} aria-label="Automatic" title="Automatic" className="text-swatch auto" onClick={() => onPick(null, true)} />
      )}
      {colors.map((col) => (
        <button key={col} role="radio" aria-checked={current === col} aria-label={col} className="text-swatch" style={{ background: col }} onClick={() => onPick(col, true)} />
      ))}
      <label
        className="text-swatch custom"
        data-custom={custom || undefined}
        aria-checked={custom}
        role="radio"
        title="Any colour"
        style={custom ? ({ "--swatch": current } as React.CSSProperties) : undefined}
      >
        <input
          type="color"
          aria-label={`${label}: any colour`}
          value={(current ?? "#000000").toLowerCase()}
          onInput={(e) => onPick((e.target as HTMLInputElement).value.toUpperCase(), false)}
          onChange={(e) => onPick(e.target.value.toUpperCase(), true)}
        />
      </label>
    </div>
  );
}

/** Fonts in one row you can drag or wheel sideways (like the social networks), each in its own face. */
function FontPicker({
  fonts,
  value,
  onChoose,
}: {
  fonts: readonly (typeof TEXT_FONTS)[number][];
  value: TextStyle["font"];
  onChoose: (font: TextStyle["font"]) => void;
}) {
  // Its own component so the row exists when the drag-scroll hook attaches to it.
  const row = useDragScroll<HTMLDivElement>();
  return (
    <div ref={row.ref} className="text-fonts" role="radiogroup" aria-label="Font">
      {fonts.map((f) => (
        <button
          key={f.id}
          role="radio"
          aria-checked={value === f.id}
          className="text-font"
          style={{ fontFamily: f.stack }}
          onClick={(e) => {
            onChoose(f.id);
            row.reveal(e.currentTarget);
          }}
        >
          {f.label}
        </button>
      ))}
    </div>
  );
}

/** Controls over the full-screen player: they fade away (with the cursor) while it plays. */
function TheaterBar({
  playing,
  time,
  total,
  onTogglePlay,
  onSeek,
  onExit,
}: {
  playing: boolean;
  time: number;
  total: number;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  onExit: () => void;
}) {
  const [awake, setAwake] = useState(true);
  const timer = useRef(0);
  useEffect(() => {
    const wake = () => {
      setAwake(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setAwake(false), 2200);
    };
    wake();
    window.addEventListener("pointermove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("keydown", wake);
      window.clearTimeout(timer.current);
    };
  }, []);
  const shown = awake || !playing;
  useEffect(() => {
    document.documentElement.classList.toggle("theater-idle", !shown);
    return () => document.documentElement.classList.remove("theater-idle");
  }, [shown]);
  const progress = total > 0 ? Math.min(1, time / total) : 0;
  return (
    <motion.div
      className="theater-bar"
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: shown ? 1 : 0, y: shown ? 0 : 12 }}
      transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
      onPointerMove={() => setAwake(true)}
    >
      <button className="theater-play" aria-label={playing ? "Pause" : "Play"} title="Play / pause (Space)" onClick={onTogglePlay}>
        {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
      </button>
      <span className="theater-time">{clock(time, true)}</span>
      <input
        className="theater-scrub"
        type="range"
        min={0}
        max={Math.max(total, 0.01)}
        step={0.01}
        value={Math.min(time, total)}
        aria-label="Position"
        style={{ "--p": `${progress * 100}%` } as React.CSSProperties}
        onChange={(e) => onSeek(Number(e.target.value))}
      />
      <span className="theater-time dim">{clock(total, true)}</span>
      <button className="theater-exit" aria-label="Leave full screen" title="Leave full screen (Esc)" onClick={onExit}>
        <Minimize2 size={17} />
      </button>
    </motion.div>
  );
}

function Viewer({
  videoRef,
  src,
  size,
  recipe,
  aspect,
  veil,
  veilWhite,
  source,
  overlays,
  pip,
  guide,
  look,
  mainHidden,
  onMetadata,
  onError,
  onCrop,
  onTogglePlay,
  theater = false,
  theaterControls,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  src: string;
  size: { w: number; h: number } | null;
  recipe: VideoRecipe;
  aspect: number | null;
  veil: number;
  veilWhite?: boolean;
  source: Source;
  /** Track videos; they fill the exported frame (the crop area), bottom track first. */
  overlays: React.ReactNode;
  /** Colour look and picture effects (preview of the export). */
  look: Look;
  /** Past the main clip's end: black under the track clips. */
  mainHidden: boolean;
  /** The selected picture-in-picture window, movable and resizable in place. */
  pip: React.ComponentProps<typeof PipFrame> | null;
  /** The preset's safe zone, shown over the exported frame. */
  guide: { zone: SafeZone; outside: boolean } | null;
  onMetadata: () => void;
  onError: () => void;
  onCrop: (crop: CropRect, commit: boolean) => void;
  onTogglePlay: () => void;
  /** Full screen: only the exported picture, as big as it fits, with its own controls. */
  theater?: boolean;
  theaterControls?: React.ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setRoom({ w: el.clientWidth, h: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const picture = size ? rotatedSize(size, recipe.rotate) : null;
  // With a background the stage is the preset's frame, and the video sits on it.
  const canvas = recipe.size ? recipe.canvas : null;
  const turned = picture && canvas && recipe.size ? { w: recipe.size.width, h: recipe.size.height } : picture;
  const c = recipe.crop ?? { x: 0, y: 0, width: 1, height: 1 };
  const pad = 24;
  // Full screen fits the exported picture (the crop) edge to edge; editing fits the whole frame.
  const k = turned
    ? theater
      ? Math.min(room.w / (turned.w * c.width), room.h / (turned.h * c.height))
      : Math.min((room.w - pad * 2) / turned.w, (room.h - pad * 2) / turned.h)
    : 0;
  const bw = turned ? Math.max(0, turned.w * k) : 0;
  const bh = turned ? Math.max(0, turned.h * k) : 0;
  const fit = canvas && picture ? Math.min(bw / picture.w, bh / picture.h) * canvas.scale : k;
  const vw = picture ? picture.w * fit : 0;
  const vh = picture ? picture.h * fit : 0;
  const sideways = recipe.rotate % 180 === 90;
  // Rounded corners belong to the part of the video inside the frame, as in the export.
  const [cutX, cutY] = [Math.max(0, vw - bw) / 2, Math.max(0, vh - bh) / 2];
  const corner = canvas ? canvas.radius * Math.min(vw - cutX * 2, vh - cutY * 2) : 0;
  const clipPath = corner > 0 ? `inset(${sideways ? `${cutX}px ${cutY}px` : `${cutY}px ${cutX}px`} round ${corner}px)` : undefined;
  const transform = `translate(-50%, -50%) scale(${recipe.flipH ? -1 : 1}, ${recipe.flipV ? -1 : 1}) rotate(${recipe.rotate}deg)`;

  return (
    <div ref={wrapRef} className="video-view" data-theater={theater || undefined}>
      <div
        className="frame-window"
        style={theater ? { width: c.width * bw, height: c.height * bh } : { width: bw, height: bh }}
      >
      <div
        className="canvas-frame"
        data-ready={Boolean(size) && source !== "preparing"}
        style={{ width: bw, height: bh, left: theater ? -c.x * bw : 0, top: theater ? -c.y * bh : 0 }}
        onClick={(e) => !(e.target as Element).closest(".crop-rect, .pip-frame") && onTogglePlay()}
      >
        <LookFilter id="mpegio-look" look={look} width={c.width * bw} />
        <div className="picture" style={lookIsNeutral(look) ? undefined : { filter: "url(#mpegio-look)" }}>
        {canvas?.background === "blur" && size && !mainHidden && <BlurBackdrop videoRef={videoRef} size={size} recipe={recipe} width={bw} height={bh} />}
        {src && (
          <video
            ref={videoRef}
            src={src}
            crossOrigin="anonymous"
            preload="auto"
            playsInline
            onLoadedMetadata={onMetadata}
            onError={onError}
            style={{ width: sideways ? vh : vw, height: sideways ? vw : vh, transform, clipPath, visibility: mainHidden ? "hidden" : "visible" }}
          />
        )}
        <div className="overlay-layer" style={{ left: c.x * bw, top: c.y * bh, width: c.width * bw, height: c.height * bh }}>
          {overlays}
        </div>
        </div>
        <div className="fx-layer" style={{ left: c.x * bw, top: c.y * bh, width: c.width * bw, height: c.height * bh }} aria-hidden>
          {look.vignette > 0 && <span className="vignette" style={vignetteStyle(look.vignette) ?? undefined} />}
          <GrainOverlay amount={look.grain} />
        </div>
        <span className="fade-veil" data-white={veilWhite || undefined} style={{ opacity: veil }} aria-hidden />
        {guide && recipe.size && turned && !theater && (
          <div className="safe-layer" style={{ left: c.x * bw, top: c.y * bh, width: c.width * bw, height: c.height * bh }}>
            <SafeZoneGuide zone={guide.zone} outside={guide.outside} frame={recipe.size} />
          </div>
        )}
        {recipe.crop && turned && !theater && <CropFrame crop={recipe.crop} width={bw} height={bh} full={turned} aspect={aspect} onChange={onCrop} />}
        {pip && !theater && (
          <div className="pip-layer" style={{ left: c.x * bw, top: c.y * bh, width: c.width * bw, height: c.height * bh }}>
            <PipFrame {...pip} />
          </div>
        )}
      </div>
      </div>
      {theater && theaterControls}
      <AnimatePresence>
        {(source === "preparing" || !size) && source !== "failed" && (
          <motion.div className="video-status" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <span className="canvas-loading" />
            {source === "preparing" && <span>Preparing a preview of this video…</span>}
          </motion.div>
        )}
      </AnimatePresence>
      {source === "failed" && <p className="canvas-message">This video can’t be previewed here, but cutting and export still work.</p>}
    </div>
  );
}

/**
 * The main video filling the frame, blurred — drawn small from the playing <video>, so it is
 * always in sync. The edges are stretched into a margin, so the blur doesn't fade out there
 * (as in the export).
 */
function BlurBackdrop({
  videoRef,
  size,
  recipe,
  width,
  height,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  size: { w: number; h: number };
  recipe: VideoRecipe;
  width: number;
  height: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { rotate, flipH, flipV } = recipe;
  const short = Math.min(width, height);
  const k = short > 0 ? 120 / short : 0;
  const iw = Math.max(1, Math.round(width * k));
  const ih = Math.max(1, Math.round(height * k));
  const m = Math.ceil(120 * CANVAS_BLUR * 3);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let raf = 0;
    let drawn = "";
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      const now = `${video.currentSrc}|${video.currentTime}`;
      if (now === drawn) return;
      drawn = now;
      const turned = rotatedSize(size, rotate);
      const cover = Math.max(iw / turned.w, ih / turned.h);
      ctx.save();
      ctx.translate(m + iw / 2, m + ih / 2);
      ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      ctx.rotate((rotate * Math.PI) / 180);
      ctx.drawImage(video, (-size.w * cover) / 2, (-size.h * cover) / 2, size.w * cover, size.h * cover);
      ctx.restore();
      ctx.drawImage(canvas, m, m, iw, 1, m, 0, iw, m);
      ctx.drawImage(canvas, m, m + ih - 1, iw, 1, m, m + ih, iw, m);
      ctx.drawImage(canvas, m, 0, 1, ih + m * 2, 0, 0, m, ih + m * 2);
      ctx.drawImage(canvas, m + iw - 1, 0, 1, ih + m * 2, m + iw, 0, m, ih + m * 2);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [videoRef, size, rotate, flipH, flipV, iw, ih, m]);
  const edge = k > 0 ? m / k : 0;
  return (
    <canvas
      ref={ref}
      className="blur-backdrop"
      width={iw + m * 2}
      height={ih + m * 2}
      style={{ left: -edge, top: -edge, width: width + edge * 2, height: height + edge * 2, filter: `blur(${CANVAS_BLUR * short}px)` }}
      aria-hidden
    />
  );
}

/** How close to an edge of the safe zone a dragged window snaps to it, screen pixels. */
const ZONE_SNAP = 7;

/**
 * Drag to move a picture-in-picture window; pull the corner to resize it (aspect kept).
 * With a safe zone in view, a moved window catches on the zone's edges.
 */
function PipFrame({
  rect,
  heightOf,
  onChange,
  zone,
}: {
  rect: ClipRect;
  heightOf: (width: number) => number;
  onChange: (rect: ClipRect, commit: boolean) => void;
  zone: SafeZone | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ mode: "move" | "size"; x0: number; y0: number; rect: ClipRect; last: ClipRect } | null>(null);
  const h = heightOf(rect.width);

  const begin = (mode: "move" | "size") => (e: React.PointerEvent) => {
    e.stopPropagation();
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointers can't be captured.
    }
    drag.current = { mode, x0: e.clientX, y0: e.clientY, rect, last: rect };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    const layer = ref.current?.parentElement?.getBoundingClientRect();
    if (!d || !layer) return;
    const dx = (e.clientX - d.x0) / layer.width;
    const dy = (e.clientY - d.y0) / layer.height;
    let next: ClipRect;
    if (d.mode === "move") {
      const hh = heightOf(d.rect.width);
      let [x, y] = [d.rect.x + dx, d.rect.y + dy];
      if (zone) {
        y = catchOn(y, [zone.top, zone.bottom - hh], ZONE_SNAP / layer.height);
        const right = zoneRight(zone, y + hh);
        x = catchOn(x, [zone.left, right - d.rect.width, (zone.left + right - d.rect.width) / 2], ZONE_SNAP / layer.width);
      }
      next = {
        ...d.rect,
        x: Math.min(Math.max(x, 0), Math.max(0, 1 - d.rect.width)),
        y: Math.min(Math.max(y, 0), Math.max(0, 1 - hh)),
      };
    } else {
      let w = Math.min(Math.max(d.rect.width + dx, 0.15), 1 - d.rect.x);
      // Keep the bottom inside the frame too.
      while (w > 0.15 && d.rect.y + heightOf(w) > 1) w -= 0.005;
      next = { ...d.rect, width: w };
    }
    d.last = next;
    onChange(next, false);
  };
  const end = () => {
    const d = drag.current;
    drag.current = null;
    if (d && d.last !== d.rect) onChange(d.last, true);
  };

  return (
    <div
      ref={ref}
      className="pip-frame"
      style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${h * 100}%` }}
      onPointerDown={begin("move")}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <span className="pip-handle" onPointerDown={begin("size")} />
    </div>
  );
}

/** `v`, or the nearest of `stops` within `reach` of it. */
function catchOn(v: number, stops: number[], reach: number): number {
  const near = stops.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  return Math.abs(near - v) <= reach ? near : v;
}

/** The Audio Studio's stage: the whole result as one waveform — click or drag to move. */
function AudioStage({
  name,
  peaks,
  parts,
  duration,
  mainTotal,
  total,
  out,
  level,
  failed,
  onSeek,
  onTogglePlay,
}: {
  name: string;
  peaks: Uint8Array | undefined;
  parts: Segment[];
  duration: number;
  mainTotal: number;
  total: number;
  out: number;
  /** Fade level now (the bars dim with it). */
  level: number;
  failed: boolean;
  onSeek: (o: number) => void;
  onTogglePlay: () => void;
}) {
  const BARS = 220;
  const bars = useMemo(() => {
    if (!peaks || !peaks.length || !duration || !total) return [];
    return Array.from({ length: BARS }, (_, k) => {
      const o = ((k + 0.5) / BARS) * total;
      if (o >= mainTotal) return 0.015;
      const { index, into } = partAtOutput(parts, o);
      const t = parts[index].start + into * speedOf(parts[index]);
      const i = Math.min(peaks.length - 1, Math.floor((t / duration) * peaks.length));
      // Loudest of a small neighbourhood, so short peaks still show.
      let p = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(peaks.length - 1, i + 2); j++) p = Math.max(p, peaks[j]);
      return Math.max(0.015, p / 255);
    });
  }, [peaks, parts, duration, mainTotal, total]);
  const drag = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const seekAt = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (r && total) onSeek(Math.min(Math.max((clientX - r.left) / r.width, 0), 1) * total);
  };
  const played = total ? out / total : 0;
  const path = (from: number, to: number) =>
    bars
      .map((h, k) => ({ h, k }))
      .filter(({ k }) => k >= from && k < to)
      .map(({ h, k }) => `M${k + 0.2},${50 - h * 46}h0.6v${h * 92}h-0.6z`)
      .join("");
  const split = Math.round(played * BARS);

  return (
    <div className="audio-stage">
      <div className="audio-head">
        <span className="audio-time">{clock(out, true)}</span>
        <span className="audio-total">of {clock(total, true)}</span>
      </div>
      <div
        ref={ref}
        className="audio-wave"
        onPointerDown={(e) => {
          drag.current = true;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic pointers can't be captured.
          }
          seekAt(e.clientX);
        }}
        onPointerMove={(e) => drag.current && seekAt(e.clientX)}
        onPointerUp={() => (drag.current = false)}
        onDoubleClick={onTogglePlay}
        title="Click or drag to move · double-click to play"
      >
        {bars.length ? (
          <svg viewBox={`0 0 ${BARS} 100`} preserveAspectRatio="none" style={{ opacity: 0.35 + 0.65 * level }}>
            <path className="played" d={path(0, split)} />
            <path className="ahead" d={path(split, BARS)} />
          </svg>
        ) : (
          <span className="canvas-loading" />
        )}
        <span className="audio-playhead" style={{ left: `${played * 100}%` }} />
      </div>
      <p className="audio-name">{failed ? "This file can’t be played here, but cutting and export still work." : name}</p>
    </div>
  );
}
