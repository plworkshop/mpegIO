// The Video Studio timeline, in output time: the main clip's parts play back to back (V1);
// extra video tracks sit above it (V2, V3 …), audio tracks below (A1, A2 …).
//
// Direct manipulation throughout:
// - click or drag on the ruler / empty track space, or grab the playhead handle, to scrub;
// - drag any part or clip along its track (main parts reorder, clips move with snapping),
//   onto another track of its kind (main parts can go up onto a video track), or by an
//   edge to trim;
// - Ctrl + wheel zooms around the pointer, Shift + wheel pans; the bar below shows where
//   you are and can be dragged.

import { useEffect, useMemo, useRef, useState } from "react";
import { Film, Maximize2, Minus, Music2, Plus, Type, VolumeX, X } from "lucide-react";

import { shortcut, type Filmstrip } from "../../lib/platform";
import { MIN_PART, clipEnd, clipLength, clock, layout, speedOf, type Segment, type TrackClip } from "../../lib/video";

/** A track row: video tracks are V2, V3 …, audio tracks A1, A2 … (they may be empty). */
export interface Lane {
  kind: "video" | "audio";
  lane: number;
}

export type Selection = { kind: "part"; index: number } | { kind: "clip"; id: string } | null;

type Drag =
  | { mode: "seek" }
  | { mode: "pan"; x0: number; offset0: number }
  | { mode: "part-start" | "part-end"; index: number; x0: number; parts: Segment[] }
  | { mode: "part-move"; index: number; x0: number; y0: number; grab: number; moved: boolean }
  | { mode: "move" | "trim-start" | "trim-end"; id: string; x0: number; y0: number; clip: TrackClip; moved: boolean };

/** Where a dragged main part would land. */
type PartDrop = { kind: "reorder"; order: number[] } | { kind: "track"; lane: number; at: number };

const SNAP_PX = 8;
const MAX_ZOOM = 64;

export function VideoTimeline({
  active = true,
  height,
  mainKind = "video",
  mainPeaks,
  total,
  duration,
  parts,
  overlap = 0,
  clips,
  lanes,
  time,
  playing,
  selection,
  mainStrip,
  strips,
  peaks,
  onSeek,
  onSelect,
  onParts,
  onClips,
  onScrubSource,
  onAddToLane,
  onRemoveLane,
  onDetachPart,
}: {
  /** The studio's tab is in front (keys act). */
  active?: boolean;
  /** Set by the bar above the timeline; null = automatic. */
  height: number | null;
  /** The main track is a video (V1) or, in the Audio Studio, a sound (A1). */
  mainKind?: "video" | "audio";
  /** Waveform of the main file (audio main track). */
  mainPeaks?: Uint8Array;
  /** Output length (the main clip after cutting, or longer with track clips past it). */
  total: number;
  /** Main clip source length. */
  duration: number;
  parts: Segment[];
  /** Crossfade / slide / zoom: how long consecutive parts overlap. */
  overlap?: number;
  clips: TrackClip[];
  /** Tracks the user created (empty ones included). */
  lanes: Lane[];
  /** Playhead, output time. */
  time: number;
  playing: boolean;
  selection: Selection;
  mainStrip: Filmstrip | null;
  strips: Record<number, Filmstrip>;
  peaks: Record<number, Uint8Array>;
  onSeek: (outputTime: number) => void;
  onSelect: (s: Selection) => void;
  onParts: (parts: Segment[], commit: boolean) => void;
  onClips: (clips: TrackClip[], commit: boolean) => void;
  /** While trimming a part, show that source frame. */
  onScrubSource: (sourceTime: number) => void;
  /** Pick a file from a folder for this track. */
  onAddToLane: (lane: Lane) => void;
  onRemoveLane: (lane: Lane) => void;
  /** A main part was dragged onto track `lane` (of the main track's kind), to start at output time `at`. */
  onDetachPart: (index: number, lane: number, at: number) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const laneRefs = useRef(new Map<string, HTMLDivElement>());
  const drag = useRef<Drag | null>(null);
  const last = useRef<{ parts?: Segment[]; clips?: TrackClip[] }>({});
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState<Drag["mode"] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [glide, setGlide] = useState(false);
  // While the head of a part is trimmed, parts keep their places (the gap closes on release).
  const [frozen, setFrozen] = useState<{ at: number; len: number }[] | null>(null);
  // The scale holds still while something is dragged (it settles, animated, on release).
  const [viewLock, setViewLock] = useState<number | null>(null);
  // A main part being dragged: where it floats, and where it would land.
  const [partDrag, setPartDrag] = useState<{ index: number; at: number; drop: PartDrop } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    const el = rulerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const clipsEnd = clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const view = viewLock ?? Math.max(total, clipsEnd, 1) * 1.03 + 0.2;
  const visible = view / zoom;
  const maxOffset = Math.max(0, view - visible);
  const off = Math.min(Math.max(offset, 0), maxOffset);
  const pxs = width > 0 ? width / visible : 0;
  const px = (t: number) => (t - off) * pxs;
  const timeAt = (clientX: number) => {
    const r = rulerRef.current!.getBoundingClientRect();
    return Math.min(Math.max(off + (clientX - r.left) / pxs, 0), view);
  };

  // Latest values for listeners that live outside React's render.
  const live = useRef({ zoom, off, view, width, pxs, time, active });
  live.current = { zoom, off, view, width, pxs, time, active };

  /** Zooms to `next`, keeping output time `anchor` under x `anchorX` (px from the ruler's left). */
  const zoomTo = (next: number, anchor?: number, anchorX?: number) => {
    const { view: v, width: w, off: o, pxs: p, zoom: z } = live.current;
    const nz = Math.min(Math.max(next, 1), MAX_ZOOM);
    if (!w || nz === z) return;
    const ax = Math.min(Math.max(anchorX ?? w / 2, 0), w);
    const at = anchor ?? o + ax / p;
    const nv = v / nz;
    setZoom(nz);
    setOffset(Math.min(Math.max(at - ax / (w / nv), 0), Math.max(0, v - nv)));
  };
  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const { zoom: z, off: o, pxs: p, view: v, width: w } = live.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const r = rulerRef.current!.getBoundingClientRect();
        const ax = Math.min(Math.max(e.clientX - r.left, 0), w);
        zoomRef.current(z * (e.deltaY < 0 ? 1.2 : 1 / 1.2), o + ax / p, ax);
      } else if (z > 1 && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) {
        e.preventDefault();
        const d = e.deltaX || e.deltaY;
        setOffset(Math.min(Math.max(o + d / p, 0), Math.max(0, v - v / z)));
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // Keys: = / - zoom around the playhead, 0 fits everything.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (!live.current.active) return;
      if (el?.tagName === "INPUT" && (el as HTMLInputElement).type !== "range") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const { zoom: z, off: o, pxs: p, time: t } = live.current;
      if (e.key === "=" || e.key === "+") zoomRef.current(z * 1.5, t, (t - o) * p);
      else if (e.key === "-" || e.key === "_") zoomRef.current(z / 1.5, t, (t - o) * p);
      else if (e.key === "0") {
        setZoom(1);
        setOffset(0);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  // While playing zoomed in, the view pages along with the playhead.
  useEffect(() => {
    if (!playing || zoom <= 1) return;
    if (time < off || time > off + visible * 0.92) setOffset(Math.min(Math.max(time - visible * 0.08, 0), maxOffset));
  }, [playing, zoom, time, off, visible, maxOffset]);

  const places = useMemo(() => layout(parts, overlap), [parts, overlap]);
  const lanesOf = (kind: Lane["kind"]) => [
    ...new Set([...clips.filter((c) => c.kind === kind).map((c) => c.lane), ...lanes.filter((l) => l.kind === kind).map((l) => l.lane)]),
  ];
  const videoLanes = lanesOf("video").sort((a, b) => b - a);
  const audioLanes = lanesOf("audio").sort((a, b) => a - b);
  const audioOffset = mainKind === "audio" ? 1 : 0;

  /** Moves `t` onto a nearby edge (playhead, start / end, part and clip edges). */
  const snap = (t: number, except?: string) => {
    const targets = [0, total, time, ...places.flatMap((p) => [p.at, p.at + p.len])];
    for (const c of clips) if (c.id !== except) targets.push(c.at, clipEnd(c));
    let best = t;
    let bestDist = SNAP_PX / pxs;
    for (const x of targets) {
      const d = Math.abs(x - t);
      if (d < bestDist) {
        best = x;
        bestDist = d;
      }
    }
    return best;
  };

  /** Track of `kind` under the pointer, if any. */
  const laneAt = (clientY: number, kind: "video" | "audio"): number | null => {
    for (const [key, el] of laneRefs.current) {
      const [k, lane] = key.split(":");
      if (k !== kind) continue;
      const r = el.getBoundingClientRect();
      if (clientY >= r.top && clientY < r.bottom) return Number(lane);
    }
    return null;
  };

  const capture = (e: React.PointerEvent) => {
    try {
      rootRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointers can't be captured; dragging still works over the timeline.
    }
  };

  const startSeek = (e: React.PointerEvent, animate: boolean) => {
    capture(e);
    drag.current = { mode: "seek" };
    setDragging("seek");
    setGlide(animate);
    onSeek(Math.min(timeAt(e.clientX), total));
  };

  const down = (e: React.PointerEvent) => {
    if (!total || e.button > 0) return;
    const el = e.target as HTMLElement;
    if (el.closest(".tl-footer, .lane-tools, .lane-empty")) return;
    const edge = el.closest<HTMLElement>("[data-edge]");
    const clipEl = el.closest<HTMLElement>("[data-clip]");
    const partEl = el.closest<HTMLElement>("[data-part]");

    if (edge?.dataset.part !== undefined) {
      const index = Number(edge.dataset.part);
      capture(e);
      const mode = edge.dataset.edge === "start" ? "part-start" : "part-end";
      drag.current = { mode, index, x0: e.clientX, parts };
      setViewLock(view);
      if (mode === "part-start") setFrozen(places);
      setDragging(mode);
      onSelect({ kind: "part", index });
      return;
    }
    if (clipEl) {
      const clip = clips.find((c) => c.id === clipEl.dataset.clip);
      if (!clip) return;
      capture(e);
      const mode = edge ? (edge.dataset.edge === "start" ? "trim-start" : "trim-end") : "move";
      drag.current = { mode, id: clip.id, x0: e.clientX, y0: e.clientY, clip, moved: false };
      setViewLock(view);
      if (mode !== "move") setDragging(mode);
      setDragId(clip.id);
      onSelect({ kind: "clip", id: clip.id });
      return;
    }
    if (partEl) {
      const index = Number(partEl.dataset.part);
      capture(e);
      drag.current = { mode: "part-move", index, x0: e.clientX, y0: e.clientY, grab: timeAt(e.clientX) - places[index].at, moved: false };
      setViewLock(view);
      onSelect({ kind: "part", index });
      return;
    }
    // Ruler or empty track space: the playhead jumps there and follows.
    startSeek(e, true);
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.mode === "seek") {
      setGlide(false);
      onSeek(Math.min(timeAt(e.clientX), total));
      return;
    }
    if (d.mode === "pan") {
      const r = rulerRef.current!.getBoundingClientRect();
      setOffset(Math.min(Math.max(d.offset0 + ((e.clientX - d.x0) / r.width) * view, 0), maxOffset));
      return;
    }
    const dt = (e.clientX - d.x0) / pxs;

    if (d.mode === "part-start" || d.mode === "part-end") {
      const s = d.parts[d.index];
      const updated =
        d.mode === "part-start"
          ? { ...s, start: Math.min(Math.max(s.start + dt * speedOf(s), 0), s.end - MIN_PART) }
          : { ...s, end: Math.max(Math.min(s.end + dt * speedOf(s), duration), s.start + MIN_PART) };
      const next = d.parts.map((x, j) => (j === d.index ? updated : x));
      if (d.mode === "part-start") {
        // The trimmed part's head follows the pointer; the rest stays until release.
        const base = layout(d.parts, overlap);
        const shift = (updated.start - s.start) / speedOf(s);
        setFrozen(base.map((q, j) => (j === d.index ? { at: q.at + shift, len: q.len - shift } : q)));
      }
      last.current = { parts: next };
      onParts(next, false);
      onScrubSource(d.mode === "part-start" ? updated.start : updated.end - 0.001);
      return;
    }

    if (!("moved" in d)) return;
    if (!d.moved && Math.abs(e.clientX - d.x0) < 4 && Math.abs(e.clientY - d.y0) < 4) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(d.mode);
    }

    if (d.mode === "part-move") {
      const at = Math.max(0, timeAt(e.clientX) - d.grab);
      const track = parts.length > 1 ? laneAt(e.clientY, mainKind) : null;
      if (track !== null) {
        const dropAt = snap(at);
        setPartDrag({ index: d.index, at: dropAt, drop: { kind: "track", lane: track, at: dropAt } });
        return;
      }
      // Reorder: the part slots in before the first other part whose middle is past the pointer.
      const others = parts.map((_, i) => i).filter((i) => i !== d.index);
      const otherPlaces = layout(others.map((i) => parts[i]), overlap);
      const pointer = timeAt(e.clientX);
      const slot = otherPlaces.filter((p) => p.at + p.len / 2 < pointer).length;
      setPartDrag({ index: d.index, at, drop: { kind: "reorder", order: [...others.slice(0, slot), d.index, ...others.slice(slot)] } });
      return;
    }

    if (!("clip" in d)) return;
    const c = d.clip;
    let next: TrackClip;
    if (d.mode === "move") {
      let at = Math.max(0, c.at + dt);
      const head = snap(at, c.id);
      const tail = snap(at + clipLength(c), c.id) - clipLength(c);
      if (head !== at && (tail === at || Math.abs(head - at) <= Math.abs(tail - at))) at = head;
      else if (tail !== at) at = Math.max(0, tail);
      next = { ...c, at, lane: laneAt(e.clientY, c.kind) ?? c.lane };
    } else if (d.mode === "trim-start") {
      let at = snap(Math.max(0, c.at + dt), c.id);
      at = Math.min(Math.max(at, c.at - c.start), clipEnd(c) - MIN_PART);
      next = { ...c, at, start: c.start + (at - c.at) };
    } else {
      const end = snap(clipEnd(c) + dt, c.id);
      next = { ...c, end: Math.min(Math.max(c.start + (end - c.at), c.start + MIN_PART), c.sourceDuration) };
    }
    const all = clips.map((x) => (x.id === c.id ? next : x));
    last.current = { clips: all };
    onClips(all, false);
  };

  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setDragging(null);
    setDragId(null);
    setFrozen(null);
    setViewLock(null);
    const pd = partDrag;
    setPartDrag(null);
    if (!d) return;
    const clicked = (d.mode === "move" || d.mode === "trim-start" || d.mode === "trim-end" || d.mode === "part-move") && !d.moved;
    if (clicked) {
      // A click on a part or clip selects it and moves the playhead there.
      setGlide(true);
      onSeek(Math.min(timeAt(e.clientX), total));
    } else if (d.mode === "part-move") {
      if (pd?.drop.kind === "track") {
        onDetachPart(d.index, pd.drop.lane, pd.drop.at);
      } else if (pd?.drop.kind === "reorder" && pd.drop.order.some((i, j) => i !== j)) {
        onParts(pd.drop.order.map((i) => parts[i]), true);
        onSelect({ kind: "part", index: pd.drop.order.indexOf(d.index) });
      }
    } else if (last.current.parts) onParts(last.current.parts, true);
    else if (last.current.clips) onClips(last.current.clips, true);
    last.current = {};
  };

  // Ruler labels every 0.1, 0.5, 1, 2, 5 … s, at least 64 px apart.
  const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => s * pxs >= 64) ?? 600;
  const ticks: number[] = [];
  const minorTicks: number[] = [];
  if (pxs > 0) {
    for (let t = Math.floor(off / step) * step; t <= off + visible + 1e-6; t += step) ticks.push(Math.round(t * 1000) / 1000);
    const minor = step / 5;
    if (minor * pxs >= 8) for (let t = Math.floor(off / minor) * minor; t <= off + visible; t += minor) minorTicks.push(Math.round(t * 1000) / 1000);
  }

  const laneRef = (key: string) => (el: HTMLDivElement | null) => {
    if (el) laneRefs.current.set(key, el);
    else laneRefs.current.delete(key);
  };

  const clipView = (c: TrackClip) => (
    <div
      key={c.id}
      className="tclip"
      data-clip={c.id}
      data-kind={c.text ? "text" : c.kind}
      data-pip={c.rect && !c.text ? true : undefined}
      data-selected={selection?.kind === "clip" && selection.id === c.id}
      data-dragging={dragId === c.id ? (dragging ?? undefined) : undefined}
      style={{ left: px(c.at), width: Math.max(4, clipLength(c) * pxs) }}
    >
      <div className="tclip-media" aria-hidden>
        {c.text ? (
          <span className="tclip-text">
            <Type size={11} /> {c.text.content || " "}
          </span>
        ) : c.kind === "video" ? (
          <Frames strip={strips[c.fileId]} from={c.start} to={c.end} pxs={pxs} />
        ) : (
          <Wave peaks={peaks[c.fileId]} duration={c.sourceDuration} from={c.start} to={c.end} pxs={pxs} />
        )}
      </div>
      {!c.text && (
      <span className="tclip-name">
        {c.text ? <Type size={11} /> : c.kind === "video" ? <Film size={11} /> : <Music2 size={11} />}
        {c.volume === 0 && !c.text && <VolumeX size={11} />}
        {c.text ? "" : c.name}
      </span>
      )}
      <span className="edge start" data-edge="start" />
      <span className="edge end" data-edge="end" />
    </div>
  );

  // Main parts: their resting places, or — while one is dragged — the order it would make.
  const order = partDrag?.drop.kind === "reorder" ? partDrag.drop.order : parts.map((_, i) => i);
  const awayIndex = partDrag?.drop.kind === "track" ? partDrag.index : null;
  // A part dragged up onto a track leaves V1 (the rest close up, as they will on drop).
  const rowOrder = awayIndex === null ? order : order.filter((i) => i !== awayIndex);
  const rowPlaces = frozen ?? layout(rowOrder.map((i) => parts[i]), overlap);

  const ghostLane = partDrag?.drop.kind === "track" ? partDrag.drop.lane : null;
  const ghost =
    partDrag && ghostLane !== null ? (
      <div key="ghost" className="tclip ghost" data-kind={mainKind} style={{ left: px(partDrag.at), width: Math.max(4, places[partDrag.index].len * pxs) }}>
        <div className="tclip-media" aria-hidden>
          {mainKind === "audio" ? (
            <Wave peaks={mainPeaks} duration={duration} from={parts[partDrag.index].start} to={parts[partDrag.index].end} pxs={pxs / speedOf(parts[partDrag.index])} />
          ) : (
            <Frames strip={mainStrip} from={parts[partDrag.index].start} to={parts[partDrag.index].end} pxs={pxs / speedOf(parts[partDrag.index])} />
          )}
        </div>
      </div>
    ) : null;

  const playheadX = px(Math.min(time, total));
  return (
    <div
      ref={rootRef}
      className="vtimeline"
      data-dragging={dragging ?? undefined}
      data-zoomed={zoom > 1 || undefined}
      style={height ? { height, maxHeight: "none" } : undefined}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <span className="lane-label" />
      <div ref={rulerRef} className="vruler" aria-hidden>
        {minorTicks.map((t) => (
          <span key={`m${t}`} className="minor" style={{ left: px(t) }} />
        ))}
        {ticks.map((t) => (
          <span key={t} className="tick" style={{ left: px(t) }}>
            {clock(t, step < 1)}
          </span>
        ))}
        <span className="beyond" style={{ left: px(total) }} />
      </div>

      {videoLanes.map((lane) => (
        <TrackRow
          key={`v${lane}`}
          lane={{ kind: "video", lane }}
          laneRef={laneRef(`video:${lane}`)}
          number={lane}
          target={mainKind === "video" && ghostLane === lane}
          onAdd={onAddToLane}
          onRemove={onRemoveLane}
        >
          {[...clips.filter((c) => c.kind === "video" && c.lane === lane).map(clipView), ...(mainKind === "video" && ghostLane === lane && ghost ? [ghost] : [])]}
        </TrackRow>
      ))}

      <MainLane kind={mainKind} laneRef={laneRef("main:1")}>
        {rowOrder.map((i, k) => {
          const s = parts[i];
          const lifted = partDrag?.index === i;
          const place = rowPlaces[k] ?? { at: 0, len: 0 };
          // The dragged part floats under the pointer; its slot stays open in the row.
          const left = lifted && partDrag ? px(partDrag.at) : px(place.at);
          return (
            <div
              key={`${s.start.toFixed(3)}:${s.end.toFixed(3)}:${i}`}
              className="part"
              data-kind={mainKind}
              data-part={i}
              data-lifted={lifted || undefined}
              data-selected={selection?.kind === "part" && selection.index === i}
              style={{ left, width: Math.max(2, place.len * pxs) }}
            >
              <div className="tclip-media" aria-hidden>
                {mainKind === "audio" ? (
                  <Wave peaks={mainPeaks} duration={duration} from={s.start} to={s.end} pxs={pxs / speedOf(s)} />
                ) : (
                <Frames strip={mainStrip} from={s.start} to={s.end} pxs={pxs / speedOf(s)} />
                )}
              </div>
              {speedOf(s) !== 1 && <span className="speed-badge">{speedOf(s)}×</span>}
              <span className="edge start" data-edge="start" data-part={i} />
              <span className="edge end" data-edge="end" data-part={i} />
            </div>
          );
        })}
      </MainLane>

      {audioLanes.map((lane) => (
        <TrackRow
          key={`a${lane}`}
          lane={{ kind: "audio", lane }}
          number={lane + audioOffset}
          laneRef={laneRef(`audio:${lane}`)}
          target={mainKind === "audio" && ghostLane === lane}
          onAdd={onAddToLane}
          onRemove={onRemoveLane}
        >
          {[...clips.filter((c) => c.kind === "audio" && c.lane === lane).map(clipView), ...(mainKind === "audio" && ghostLane === lane && ghost ? [ghost] : [])]}
        </TrackRow>
      ))}

      <span className="lane-label" />
      <div className="tl-footer">
        <div
          className="overview"
          title="Drag to scroll the timeline"
          onPointerDown={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const t = ((e.clientX - r.left) / r.width) * view;
            const onThumb = (e.target as Element).closest(".overview-thumb");
            const start = onThumb ? off : Math.min(Math.max(t - visible / 2, 0), maxOffset);
            setOffset(start);
            capture(e);
            drag.current = { mode: "pan", x0: e.clientX, offset0: start };
          }}
        >
          <span className="overview-thumb" style={{ left: `${(off / view) * 100}%`, width: `${(visible / view) * 100}%` }} />
          <span className="overview-playhead" style={{ left: `${(Math.min(time, total) / view) * 100}%` }} />
        </div>
        <div className="zoom-tools">
          <button className="zoom-button" aria-label="Zoom out" title="Zoom out (−)" disabled={zoom <= 1} onClick={() => zoomTo(zoom / 1.5, time, (time - off) * pxs)}>
            <Minus size={13} />
          </button>
          <input
            type="range"
            className="zoom-slider"
            aria-label="Timeline zoom"
            min={0}
            max={1}
            step={0.001}
            value={Math.log(zoom) / Math.log(MAX_ZOOM)}
            onChange={(e) => zoomTo(Math.exp(Number(e.target.value) * Math.log(MAX_ZOOM)), time, (time - off) * pxs)}
          />
          <button className="zoom-button" aria-label="Zoom in" title={shortcut("Zoom in (=) · Ctrl + wheel")} disabled={zoom >= MAX_ZOOM} onClick={() => zoomTo(zoom * 1.5, time, (time - off) * pxs)}>
            <Plus size={13} />
          </button>
          <button
            className="zoom-button"
            aria-label="Show everything"
            title="Show everything (0)"
            disabled={zoom === 1}
            onClick={() => {
              setZoom(1);
              setOffset(0);
            }}
          >
            <Maximize2 size={12} />
          </button>
        </div>
      </div>

      <div className="tl-overlay" aria-hidden>
        <span className="beyond-shade" style={{ left: Math.max(0, px(total)) }} />
        {playheadX >= -2 && playheadX <= width + 2 && (
          <Playhead
            x={playheadX}
            time={time}
            flip={playheadX > width - 90}
            dragging={dragging === "seek"}
            glide={glide && !playing}
            onGrab={(e) => startSeek(e, false)}
          />
        )}
      </div>
    </div>
  );
}

function MainLane({
  kind,
  laneRef,
  children,
}: {
  kind: "video" | "audio";
  laneRef: (el: HTMLDivElement | null) => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <span className="lane-label" data-kind="main">
        {kind === "audio" ? <Music2 size={12} /> : <Film size={12} />}
        {kind === "audio" ? "A1" : "V1"}
      </span>
      <div ref={laneRef} className="lane" data-kind="main">
        {children}
      </div>
    </>
  );
}

/** An extra track: its clips, or — while empty — a button to pick a file for it. */
function TrackRow({
  lane,
  number,
  laneRef,
  target,
  onAdd,
  onRemove,
  children,
}: {
  lane: Lane;
  /** Shown number (A2… in the Audio Studio, where A1 is the main track). */
  number: number;
  laneRef: (el: HTMLDivElement | null) => void;
  /** Something is being dragged onto this track. */
  target: boolean;
  onAdd: (lane: Lane) => void;
  onRemove: (lane: Lane) => void;
  children: React.ReactNode[];
}) {
  const video = lane.kind === "video";
  const empty = children.length === 0;
  return (
    <>
      <span className="lane-label" data-kind={lane.kind}>
        {video ? <Film size={12} /> : <Music2 size={12} />}
        {video ? `V${number}` : `A${number}`}
        <span className="lane-tools">
          <button className="lane-tool" title={video ? "Add a video to this track" : "Add sound to this track"} onClick={() => onAdd(lane)}>
            <Plus size={11} strokeWidth={2.4} />
          </button>
          <button className="lane-tool" title="Remove this track" onClick={() => onRemove(lane)}>
            <X size={11} strokeWidth={2.4} />
          </button>
        </span>
      </span>
      <div ref={laneRef} className="lane" data-kind={lane.kind} data-empty={empty} data-target={target || undefined}>
        {empty ? (
          <button className="lane-empty" onClick={() => onAdd(lane)}>
            <Plus size={13} strokeWidth={2.4} />
            {video ? "Choose a video…" : "Choose music or a voice-over…"}
          </button>
        ) : (
          children
        )}
      </div>
    </>
  );
}

function Playhead({
  x,
  time,
  flip,
  dragging,
  glide,
  onGrab,
}: {
  x: number;
  time: number;
  /** Near the right edge the time label sits on the left. */
  flip: boolean;
  dragging: boolean;
  glide: boolean;
  onGrab: (e: React.PointerEvent) => void;
}) {
  return (
    <div className="playhead" data-dragging={dragging} data-glide={glide} data-flip={flip} style={{ transform: `translateX(${x}px)` }}>
      <span className="ph-line" />
      <span
        className="ph-knob"
        onPointerDown={(e) => {
          e.stopPropagation();
          onGrab(e);
        }}
        title="Drag to scrub"
      />
      <span className="ph-time">{clock(time, true)}</span>
    </div>
  );
}

/** Filmstrip frames of a source between `from` and `to`, laid out at `pxs` px per second. */
function Frames({ strip, from, to, pxs }: { strip: Filmstrip | null | undefined; from: number; to: number; pxs: number }) {
  if (!strip || !strip.frames.length || !strip.duration) return <span className="strip-empty" />;
  const n = strip.frames.length;
  const slot = strip.duration / n;
  return (
    <>
      {strip.frames.map((url, i) => {
        const t0 = i * slot;
        if (t0 + slot < from || t0 > to || !url) return null;
        return <img key={i} src={url} alt="" draggable={false} style={{ left: (t0 - from) * pxs, width: slot * pxs + 1 }} />;
      })}
    </>
  );
}

/** Mirrored waveform of a source between `from` and `to`. */
function Wave({ peaks, duration, from, to, pxs }: { peaks: Uint8Array | undefined; duration: number; from: number; to: number; pxs: number }) {
  if (!peaks || !peaks.length || !duration) return <span className="strip-empty" />;
  const n = peaks.length;
  const i0 = Math.max(0, Math.floor((from / duration) * n));
  const i1 = Math.min(n, Math.ceil((to / duration) * n));
  const w = Math.max(1, (to - from) * pxs);
  const step = Math.max(1, Math.floor((i1 - i0) / Math.max(1, w / 2)));
  let top = "";
  let bottom = "";
  for (let i = i0; i < i1; i += step) {
    const x = ((i / n) * duration - from) * pxs;
    const h = (peaks[i] / 255) * 46;
    top += `L${x.toFixed(1)},${(50 - h).toFixed(1)}`;
    bottom = `L${x.toFixed(1)},${(50 + h).toFixed(1)}` + bottom;
  }
  return (
    <svg className="wave" viewBox={`0 0 ${w} 100`} preserveAspectRatio="none" width={w}>
      <path d={`M0,50${top}L${w},50${bottom}Z`} />
    </svg>
  );
}
