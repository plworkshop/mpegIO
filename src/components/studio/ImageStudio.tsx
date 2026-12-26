// Image Studio: crop for social networks, rotate / flip, color — on one photo or a batch.
// Framing and color can apply to every photo at once; each photo keeps its own crop
// position. Exports run through the regular conversion queue.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Check,
  FlipHorizontal2,
  FlipVertical2,
  Redo2,
  RotateCcw,
  Save,
  RotateCw,
  SplitSquareHorizontal,
  Undo2,
} from "lucide-react";

import {
  EMPTY_RECIPE,
  NEUTRAL_COLOR,
  frame,
  imageTargets,
  lockedAspect,
  nameSuffix,
  platforms,
  sameFormatTarget,
  sanitizeImageSnapshot,
  type ColorAdjust,
  type CropRect,
  type EditRecipe,
  type Framing,
} from "../../lib/edit";
import { spring } from "../../lib/motion";
import { imagePreview, revealOutput, saveProject, shortcut, type ImagePreview, type OpenedProject } from "../../lib/platform";
import type { StudioApi } from "./VideoStudio";
import { summarize, type useConversion } from "../../lib/useConversion";
import { useHistory } from "../../lib/useHistory";
import { CopyFilesButton } from "../CopyFilesButton";
import type { FileEntry } from "../../lib/types";
import { EMPTY_CURVES, curvesAreIdentity, type Curves } from "../../lib/curves";
import { CurveEditor } from "./CurveEditor";
import { StudioCanvas } from "./StudioCanvas";
import { FramingPicker } from "./FramingPicker";
import "./ImageStudio.css";

interface StudioState {
  framing: Framing;
  recipes: Record<number, EditRecipe>;
}

type Size = { w: number; h: number };

/** A project's state for `files` (the project's files that still exist, in order). */
function restoreImages(project: OpenedProject | undefined, files: FileEntry[]) {
  if (!project) return null;
  const snap = sanitizeImageSnapshot(project.studio, project.files.length);
  if (!snap) return null;
  const recipes: Record<number, EditRecipe> = {};
  project.files.forEach((f, i) => {
    if (f && files.some((x) => x.id === f.id)) recipes[f.id] = snap.recipes[i] ?? EMPTY_RECIPE;
  });
  const current = project.files[snap.current];
  return {
    state: { framing: snap.framing, recipes: { ...Object.fromEntries(files.map((f) => [f.id, EMPTY_RECIPE])), ...recipes } },
    target: snap.target,
    quality: snap.quality,
    currentId: current && files.some((x) => x.id === current.id) ? current.id : files[0].id,
  };
}

const SLIDERS: { group: string; items: { key: keyof ColorAdjust; label: string; min: number; max: number }[] }[] = [
  {
    group: "Light",
    items: [
      { key: "exposure", label: "Exposure", min: -2, max: 2 },
      { key: "contrast", label: "Contrast", min: -1, max: 1 },
      { key: "highlights", label: "Highlights", min: -1, max: 1 },
      { key: "shadows", label: "Shadows", min: -1, max: 1 },
    ],
  },
  {
    group: "Color",
    items: [
      { key: "temperature", label: "Temperature", min: -1, max: 1 },
      { key: "tint", label: "Tint", min: -1, max: 1 },
      { key: "saturation", label: "Saturation", min: -1, max: 1 },
      { key: "vibrance", label: "Vibrance", min: -1, max: 1 },
    ],
  },
  {
    group: "Detail",
    items: [
      { key: "noise", label: "Noise reduction", min: 0, max: 1 },
      { key: "colorNoise", label: "Color noise", min: 0, max: 1 },
      { key: "grain", label: "Grain", min: 0, max: 1 },
    ],
  },
];

export function ImageStudio({
  files,
  conversion,
  active = true,
  project,
  onDirty,
  apiRef,
}: {
  files: FileEntry[];
  conversion: ReturnType<typeof useConversion>;
  /** The studio's tab is in front (keys only act then). */
  active?: boolean;
  /** Opened from a project (or restored from the last session). */
  project?: OpenedProject;
  /** Unsaved changes, for the tab's dot and the "Save changes?" question. */
  onDirty?: (dirty: boolean) => void;
  apiRef?: { current: StudioApi | null };
}) {
  const [restored] = useState(() => restoreImages(project, files));
  const activeRef = useRef(active);
  activeRef.current = active;
  const [currentId, setCurrentId] = useState(restored?.currentId ?? files[0].id);
  // Direction of the last photo change, for the slide animation (1 = next, -1 = previous).
  const [direction, setDirection] = useState(1);
  const goTo = (id: number) => {
    const from = files.findIndex((f) => f.id === currentId);
    const to = files.findIndex((f) => f.id === id);
    if (from === to) return;
    setDirection(to > from ? 1 : -1);
    setCurrentId(id);
  };
  const [tab, setTab] = useState<"crop" | "adjust">("crop");
  const [applyAll, setApplyAll] = useState(true);
  const [bypass, setBypass] = useState(false);
  const [target, setTarget] = useState<string>(restored?.target ?? "original");
  const [quality, setQuality] = useState<string>(restored?.quality ?? "high");

  const history = useHistory<StudioState>(
    restored?.state ?? {
      framing: { kind: "original" },
      recipes: Object.fromEntries(files.map((f) => [f.id, EMPTY_RECIPE])),
    },
  );
  const { framing, recipes } = history.value;

  // ---- project ----
  const [projectName, setProjectName] = useState<string | null>(project?.name || null);
  const [projectSlot, setProjectSlot] = useState<number | null>(project?.slot ?? null);
  const [savedVersion, setSavedVersion] = useState(project?.dirty ? -1 : history.version);
  const [saveError, setSaveError] = useState<string | null>(null);
  const dirty = history.version !== savedVersion;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  const makeSnapshot = () => ({
    kind: "image" as const,
    framing,
    recipes: files.map((f) => history.value.recipes[f.id] ?? EMPTY_RECIPE),
    target,
    quality,
    current: Math.max(0, files.findIndex((f) => f.id === currentId)),
  });
  const save = async (saveAs = false) => {
    const version = history.version;
    try {
      const saved = await saveProject(
        files.map((f) => f.id),
        makeSnapshot(),
        saveAs || !projectName,
        projectSlot,
      );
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
  if (apiRef) apiRef.current = { save, snapshot: () => ({ fileIds: files.map((f) => f.id), studio: makeSnapshot(), slot: projectSlot }) };
  const saveRef = useRef(save);
  saveRef.current = save;

  // ---- previews: small thumbnails for all (they also tell us sizes), a large one per photo ----
  const [thumbs, setThumbs] = useState<Record<number, ImagePreview>>({});
  const [large, setLarge] = useState<Record<number, ImagePreview>>({});
  const [failed, setFailed] = useState<Record<number, string>>({});
  const urls = useRef<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (const f of files) {
        if (cancelled) return;
        try {
          const p = await imagePreview(f.id, 320);
          urls.current.push(p.url);
          if (!cancelled) setThumbs((t) => ({ ...t, [f.id]: p }));
        } catch (err) {
          if (!cancelled) setFailed((m) => ({ ...m, [f.id]: String(err) }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [files]);

  useEffect(() => {
    if (large[currentId] || failed[currentId]) return;
    let cancelled = false;
    const edge = Math.min(4096, Math.round(Math.max(window.innerWidth, window.innerHeight) * Math.min(window.devicePixelRatio || 1, 2)));
    imagePreview(currentId, edge).then(
      (p) => {
        urls.current.push(p.url);
        if (!cancelled) setLarge((l) => ({ ...l, [currentId]: p }));
      },
      (err) => !cancelled && setFailed((m) => ({ ...m, [currentId]: String(err) })),
    );
    return () => {
      cancelled = true;
    };
  }, [currentId, large, failed]);

  // Prefetch the neighbors' large previews once the current one is in, so paging is instant.
  const largeRef = useRef(large);
  largeRef.current = large;
  const largeReady = Boolean(large[currentId]);
  useEffect(() => {
    if (!largeReady) return;
    const i = files.findIndex((f) => f.id === currentId);
    const neighbors = [files[i + 1], files[i - 1]].filter((f): f is FileEntry => Boolean(f));
    let cancelled = false;
    const edge = Math.min(4096, Math.round(Math.max(window.innerWidth, window.innerHeight) * Math.min(window.devicePixelRatio || 1, 2)));
    (async () => {
      for (const f of neighbors) {
        if (cancelled || largeRef.current[f.id]) continue;
        try {
          const p = await imagePreview(f.id, edge);
          urls.current.push(p.url);
          if (!cancelled) setLarge((l) => (l[f.id] ? l : { ...l, [f.id]: p }));
        } catch {
          // The neighbor reports its own error when it is opened.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [largeReady, currentId, files]);

  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const sizeOf = useCallback(
    (id: number): Size | null => {
      const p = large[id] ?? thumbs[id];
      return p ? { w: p.width, h: p.height } : null;
    },
    [large, thumbs],
  );

  // A photo whose size arrives after a framing was chosen gets framed then (not an undo step).
  useEffect(() => {
    if (framing.kind === "original") return;
    const missing = files.filter((f) => !recipes[f.id].crop && sizeOf(f.id));
    if (!missing.length) return;
    history.set((s) => ({
      ...s,
      recipes: { ...s.recipes, ...Object.fromEntries(missing.map((f) => [f.id, frame(s.recipes[f.id], s.framing, sizeOf(f.id)!)])) },
    }));
  }, [files, framing, recipes, sizeOf, history]);

  // ---- editing ----
  const targets = (all: boolean) => (all ? files.map((f) => f.id) : [currentId]);

  const update = (fn: (recipe: EditRecipe, id: number) => EditRecipe, all: boolean, commit: boolean, nextFraming?: Framing) => {
    const apply = commit ? history.commit : history.set;
    apply((s) => {
      const changed = Object.fromEntries(targets(all).map((id) => [id, fn(s.recipes[id], id)]));
      return { framing: nextFraming ?? s.framing, recipes: { ...s.recipes, ...changed } };
    });
  };

  const reframe = (recipe: EditRecipe, id: number, f: Framing) => {
    const size = sizeOf(id);
    return size ? frame(recipe, f, size) : { ...recipe, crop: null, size: null };
  };

  const chooseFraming = (next: Framing) =>
    update((r, id) => reframe(r, id, next), true, true, next);

  const rotate = (delta: 90 | -90) =>
    update((r, id) => reframe({ ...r, rotate: (((r.rotate + delta) % 360) + 360) % 360 as EditRecipe["rotate"] }, id, framing), applyAll, true);

  const flip = (axis: "flipH" | "flipV") => update((r, id) => reframe({ ...r, [axis]: !r[axis] }, id, framing), applyAll, true);

  const setColor = (key: keyof ColorAdjust, value: number, commit: boolean) =>
    update((r) => ({ ...r, color: { ...r.color, [key]: value } }), applyAll, commit);

  const resetColor = () => update((r) => ({ ...r, color: NEUTRAL_COLOR, curves: EMPTY_CURVES }), applyAll, true);

  const setCurves = (curves: Curves, commit: boolean) => update((r) => ({ ...r, curves }), applyAll, commit);

  const setCrop = (crop: CropRect, commit: boolean) => update((r) => ({ ...r, crop }), false, commit);

  // ---- keyboard ----
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      if ((e.target as HTMLElement)?.tagName === "INPUT" && (e.target as HTMLInputElement).type !== "range") return;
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
        void saveRef.current(e.shiftKey);
      } else if (e.key === "\\") {
        setBypass(true);
      } else if (!mod && (e.key === "ArrowRight" || e.key === "ArrowLeft") && (e.target as HTMLElement)?.tagName !== "INPUT") {
        const i = files.findIndex((f) => f.id === currentId);
        const next = files[(i + (e.key === "ArrowRight" ? 1 : files.length - 1)) % files.length];
        goTo(next.id);
      }
    };
    const up = (e: KeyboardEvent) => e.key === "\\" && setBypass(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [history, files, currentId]);

  // ---- export ----
  const summary = summarize(files, conversion.jobs);
  const exporting = summary.active > 0;
  const finished = summary.total > 0 && summary.active === 0 && summary.done > 0;
  const chosenTarget = imageTargets.find((t) => t.id === target);

  const exportAll = async () => {
    const groups = new Map<string, number[]>();
    for (const f of files) {
      const t = target === "original" ? sameFormatTarget(f.extension) : target;
      groups.set(t, [...(groups.get(t) ?? []), f.id]);
    }
    for (const [t, ids] of groups) {
      const q =
        target === "original" ? imageTargets.find((x) => x.id === t)!.qualities[0].id : (chosenTarget?.qualities.find((x) => x.id === quality)?.id ?? chosenTarget!.qualities[0].id);
      await conversion.startEdits(
        ids.map((id) => ({ fileId: id, recipe: recipes[id] })),
        t,
        q,
        nameSuffix(framing),
      );
    }
  };

  const current = files.find((f) => f.id === currentId)!;
  const recipe = recipes[currentId];
  const aspect = lockedAspect(framing);
  const index = files.findIndex((f) => f.id === currentId);
  const colorTouched = Object.values(recipe.color).some((v) => v !== 0) || !curvesAreIdentity(recipe.curves);
  // The exported size of the photo in front (crop, then the long-edge limit; never enlarged).
  const outputSize = (() => {
    const s = sizeOf(currentId);
    if (!s) return null;
    const t = recipe.rotate % 180 ? { w: s.h, h: s.w } : s;
    const c = recipe.crop ?? { x: 0, y: 0, width: 1, height: 1 };
    let w = Math.round(t.w * c.width);
    let h = Math.round(t.h * c.height);
    const long = Math.max(w, h);
    if (recipe.longEdge && long > recipe.longEdge) {
      const k = recipe.longEdge / long;
      w = Math.max(1, Math.round(w * k));
      h = Math.max(1, Math.round(h * k));
    }
    return { w, h };
  })();

  const framingLabel = useMemo(() => {
    if (framing.kind === "original") return "Original";
    if (framing.kind === "free") return "Free crop";
    const p = platforms.find((x) => x.id === framing.platformId);
    const s = p?.presets.find((x) => x.id === framing.presetId);
    return p && s ? `${p.name} · ${s.label}` : "";
  }, [framing]);

  return (
    <section className="studio">
      <header className="studio-bar">
        <span />
        <div className="studio-title">
          <span className="studio-name">{current.name}</span>
          <span className="studio-sub">
            {files.length > 1 && `${index + 1} of ${files.length} · `}
            {framingLabel}
            {projectName && <span className="project-name"> · {projectName.replace(/\.mpegio$/i, "")}{dirty ? " — edited" : " — saved"}</span>}
            {saveError && <span className="save-error"> · {saveError}</span>}
          </span>
        </div>
        <div className="studio-tools">
          <button
            className="icon-tool save-tool"
            aria-label="Save project"
            title={shortcut(projectName ? "Save project (Ctrl+S) · Save as: Ctrl+Shift+S" : "Save as a project (Ctrl+S)")}
            data-dirty={dirty || !projectName || undefined}
            onClick={() => void save()}
          >
            <Save size={16} />
          </button>
          <button className="icon-tool" aria-label="Undo" title={shortcut("Undo (Ctrl+Z)")} disabled={!history.canUndo} onClick={history.undo}>
            <Undo2 size={16} />
          </button>
          <button className="icon-tool" aria-label="Redo" title={shortcut("Redo (Ctrl+Shift+Z)")} disabled={!history.canRedo} onClick={history.redo}>
            <Redo2 size={16} />
          </button>
          <button
            className="icon-tool"
            aria-label="Hold to compare with the original"
            title="Hold to compare (\)"
            aria-pressed={bypass}
            onPointerDown={() => setBypass(true)}
            onPointerUp={() => setBypass(false)}
            onPointerLeave={() => setBypass(false)}
          >
            <SplitSquareHorizontal size={16} />
          </button>
        </div>
      </header>

      <div className="studio-main">
        <div className="studio-stage">
          <div className="canvas-slot">
            <AnimatePresence initial={false} custom={direction}>
              <motion.div
                key={currentId}
                className="canvas-slide"
                custom={direction}
                variants={slide}
                initial="enter"
                animate="center"
                exit="exit"
                transition={{ x: spring.smooth, scale: spring.smooth, opacity: { duration: 0.24 } }}
              >
                {failed[currentId] ? (
                  <p className="canvas-message">This photo can’t be previewed: {failed[currentId]}</p>
                ) : (
                  <StudioCanvas
                    preview={large[currentId] ?? thumbs[currentId]}
                    recipe={recipe}
                    bypass={bypass}
                    aspect={aspect}
                    onCrop={setCrop}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </div>
          <AnimatePresence>
            {bypass && (
              <motion.span className="compare-badge" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                Original
              </motion.span>
            )}
          </AnimatePresence>

          {files.length > 1 && (
            <div className="filmstrip" role="listbox" aria-label="Photos">
              {files.map((f) => {
                const job = conversion.jobs[f.id];
                return (
                  <button
                    key={f.id}
                    role="option"
                    aria-selected={f.id === currentId}
                    className="film"
                    onClick={() => goTo(f.id)}
                    title={f.name}
                  >
                    {thumbs[f.id] ? <img src={thumbs[f.id].url} alt="" draggable={false} /> : <span className="film-empty" />}
                    {job?.status === "done" && (
                      <span className="film-done">
                        <Check size={12} strokeWidth={3} />
                      </span>
                    )}
                    {(job?.status === "running" || job?.status === "queued") && (
                      <span className="film-progress" style={{ transform: `scaleX(${job.fraction})` }} />
                    )}
                    {job?.status === "failed" && <span className="film-failed" title={job.error} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <aside className="studio-panel">
          <div className="panel-tabs" role="tablist">
            {(["crop", "adjust"] as const).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} className="panel-tab" onClick={() => setTab(t)}>
                {tab === t && <motion.span layoutId="panel-pill" className="panel-pill" transition={spring.snappy} />}
                <span className="panel-tab-label">{t === "crop" ? "Crop" : "Adjust"}</span>
              </button>
            ))}
          </div>

          <div className="panel-body">
            {tab === "crop" ? (
              <>
                <FramingPicker framing={framing} onChoose={chooseFraming} />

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
                <div className="slider-group">
                  <Slider
                    label="Straighten"
                    unit="deg"
                    min={-45}
                    max={45}
                    step={0.1}
                    value={recipe.straighten ?? 0}
                    onChange={(v, commit) => update((r, id) => reframe({ ...r, straighten: Math.round(v * 10) / 10 }, id, framing), applyAll, commit)}
                  />
                  <p className="panel-note">Level a tilted horizon; the crop shrinks just enough to hide the corners.</p>
                </div>
                {framing.kind !== "preset" && (
                  <div className="slider-group">
                    <h3>Size</h3>
                    <div className="resize-row" role="radiogroup" aria-label="Longest side">
                      {([null, 3840, 2560, 1920, 1080] as const).map((edge) => (
                        <button
                          key={edge ?? "original"}
                          role="radio"
                          aria-checked={(recipe.longEdge ?? null) === edge}
                          className="chip small"
                          onClick={() => update((r) => ({ ...r, longEdge: edge }), applyAll, true)}
                        >
                          {edge ?? "Full"}
                        </button>
                      ))}
                    </div>
                    <p className="panel-note">
                      {outputSize
                        ? `${outputSize.w} × ${outputSize.h} px${recipe.longEdge && Math.max(outputSize.w, outputSize.h) < recipe.longEdge ? " — smaller than that already, kept as is" : ""}`
                        : "Longest side in pixels; never enlarged."}
                    </p>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="slider-group">
                  <h3>Curve</h3>
                  <CurveEditor curves={recipe.curves} onChange={setCurves} />
                </div>
                {SLIDERS.map((group) => (
                  <div key={group.group} className="slider-group">
                    <h3>{group.group}</h3>
                    {group.items.map((s) => (
                      <Slider
                        key={s.key}
                        label={s.label}
                        min={s.min}
                        max={s.max}
                        value={recipe.color[s.key]}
                        unit={s.key === "exposure" ? "ev" : "pct"}
                        onChange={(v, commit) => setColor(s.key, v, commit)}
                      />
                    ))}
                  </div>
                ))}
                <button className="link quiet reset" disabled={!colorTouched} onClick={resetColor}>
                  Reset adjustments
                </button>
              </>
            )}
          </div>

          <div className="panel-foot">
            {files.length > 1 && (
              <label className="toggle">
                <input type="checkbox" checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} />
                <span className="toggle-track" aria-hidden>
                  <span />
                </span>
                Edit all {files.length} photos together
              </label>
            )}

            <div className="export-formats" role="radiogroup" aria-label="Export format">
              {[{ id: "original", label: "Same" }, ...imageTargets.filter((t) => t.primary)].map((t) => (
                <button
                  key={t.id}
                  role="radio"
                  aria-checked={target === t.id}
                  className="chip small"
                  title={t.id === "original" ? "Keep each photo’s format (HEIC and GIF become JPG)" : undefined}
                  onClick={() => {
                    setTarget(t.id);
                    const tt = imageTargets.find((x) => x.id === t.id);
                    if (tt) setQuality(tt.qualities[0].id);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {chosenTarget && chosenTarget.qualities.length > 1 && (
              <div className="export-formats" role="radiogroup" aria-label="Quality">
                {chosenTarget.qualities.map((q) => (
                  <button key={q.id} role="radio" aria-checked={quality === q.id} className="chip small ghost" onClick={() => setQuality(q.id)}>
                    {q.label}
                  </button>
                ))}
              </div>
            )}

            {finished && !exporting ? (
              <div className="done-row">
                <button className="done-button wide" onClick={() => summary.revealJobId && revealOutput(summary.revealJobId)}>
                  <Check size={15} strokeWidth={2.4} /> Show in folder
                  {summary.failed > 0 && <span className="failed-note">{summary.failed} failed</span>}
                </button>
                <CopyFilesButton jobIds={summary.doneJobIds} />
              </div>
            ) : (
              <motion.button className="primary-button wide" whileTap={{ scale: 0.97 }} disabled={exporting} onClick={exportAll}>
                {exporting
                  ? `Exporting ${Math.min(summary.done + 1, summary.total)} of ${summary.total}…`
                  : `Export ${files.length === 1 ? "photo" : `${files.length} photos`}`}
              </motion.button>
            )}
            {finished && !exporting && (
              <button className="link quiet" onClick={exportAll}>
                Export again
              </button>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}

/** Photos slide in the direction of travel; the old one leaves the other way. */
const slide = {
  enter: (dir: number) => ({ opacity: 0, x: dir * 70, scale: 0.97 }),
  center: { opacity: 1, x: 0, scale: 1 },
  exit: (dir: number) => ({ opacity: 0, x: dir * -70, scale: 0.97 }),
};

export function Slider({
  label,
  value,
  min,
  max,
  unit,
  step = 0.01,
  neutral = 0,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  /** ev: ±stops · pct: ±percent · s: seconds · level: 0–100 % · zoom: powers of two as a percentage */
  unit: "ev" | "pct" | "s" | "level" | "x" | "db" | "st" | "deg" | "zoom";
  step?: number;
  /** Value the fill grows from and double-click resets to. */
  neutral?: number;
  onChange: (value: number, commit: boolean) => void;
}) {
  const sign = value > 0 ? "+" : "";
  const shown =
    unit === "ev"
      ? `${sign}${value.toFixed(2)}`
      : unit === "s"
        ? `${value.toFixed(1)} s`
        : unit === "level"
          ? `${Math.round(value * 100)}%`
          : unit === "zoom"
            ? `${Math.round(2 ** value * 100)}%`
          : unit === "x"
            ? `${value.toFixed(2).replace(/0$/, "")}×`
            : unit === "db"
              ? `${value > 0 ? "+" : ""}${value.toFixed(1)} dB`
              : unit === "st"
                ? `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(0)} st`
                : unit === "deg"
                  ? `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}°`
          : `${sign}${Math.round(value * 100)}`;
  const zero = ((neutral - min) / (max - min)) * 100;
  const pos = ((value - min) / (max - min)) * 100;
  return (
    <label className="slider" onDoubleClick={() => onChange(neutral, true)} title="Double-click to reset">
      <span className="slider-head">
        <span>{label}</span>
        <span className="slider-value" data-zero={value === neutral}>
          {shown}
        </span>
      </span>
      <span className="slider-track">
        <span className="slider-fill" style={{ left: `${Math.min(zero, pos)}%`, width: `${Math.abs(pos - zero)}%` }} />
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={shown}
          onChange={(e) => onChange(Number(e.target.value), false)}
          onPointerUp={(e) => onChange(Number((e.target as HTMLInputElement).value), true)}
          onKeyUp={(e) => onChange(Number((e.target as HTMLInputElement).value), true)}
        />
      </span>
    </label>
  );
}
