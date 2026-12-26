// The photo on a WebGL canvas (live color + rotation), with a crop frame on top.
// Smooth zoom (wheel / pinch toward the cursor, double-click, controls, shortcuts) and pan.

import { useCallback, useEffect, useRef, useState } from "react";
import { useMotionValue, useSpring, motion } from "motion/react";
import { Maximize, Minus, Plus } from "lucide-react";

import { rotatedSize, type CropRect, type EditRecipe } from "../../lib/edit";
import { EditRenderer } from "../../lib/editShader";
import { shortcut, type ImagePreview } from "../../lib/platform";

const PAD = 40;
/** Zoom is relative to "fit": 1 = whole photo visible. */
const MAX_ZOOM = 12;
const ZOOM_SPRING = { stiffness: 340, damping: 34, mass: 0.6 };

export function StudioCanvas({
  preview,
  recipe,
  bypass,
  aspect,
  onCrop,
}: {
  preview: ImagePreview | undefined;
  recipe: EditRecipe;
  bypass: boolean;
  /** Locked pixel aspect for the crop, or null for free. */
  aspect: number | null;
  onCrop: (crop: CropRect, commit: boolean) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<EditRenderer | null>(null);
  const [box, setBox] = useState({ w: 800, h: 600 });
  const [ready, setReady] = useState(false);
  const [glError, setGlError] = useState<string | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width, h: entry.contentRect.height }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!canvasRef.current || renderer.current) return;
    try {
      renderer.current = new EditRenderer(canvasRef.current);
    } catch (err) {
      setGlError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Upload the preview image as a texture.
  useEffect(() => {
    if (!preview || !renderer.current) return;
    // No reset of `ready`: the current picture stays until the new one is uploaded,
    // so swapping the thumbnail for the large preview never flickers.
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled || !renderer.current) return;
      renderer.current.setImage(img);
      setReady(true);
    };
    img.src = preview.url;
    return () => {
      cancelled = true;
    };
  }, [preview]);

  const full = preview ? rotatedSize({ w: preview.width, h: preview.height }, recipe.rotate) : { w: 4, h: 3 };
  const fitScale = Math.max(0.01, Math.min((box.w - PAD * 2) / full.w, (box.h - PAD * 2) / full.h));
  const width = Math.max(1, Math.round(full.w * fitScale));
  const height = Math.max(1, Math.round(full.h * fitScale));

  // ---- zoom & pan: targets in state/motion values, springs drive the transform ----
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const zoomTarget = useMotionValue(1);
  const xTarget = useMotionValue(0);
  const yTarget = useMotionValue(0);
  const scale = useSpring(zoomTarget, ZOOM_SPRING);
  const x = useSpring(xTarget, ZOOM_SPRING);
  const y = useSpring(yTarget, ZOOM_SPRING);

  const clampPan = useCallback(
    (p: { x: number; y: number }, z: number) => {
      // Keep at least part of the photo in view: no panning past its edges.
      const maxX = Math.max(0, (width * z - box.w) / 2 + PAD);
      const maxY = Math.max(0, (height * z - box.h) / 2 + PAD);
      return { x: Math.min(maxX, Math.max(-maxX, p.x)), y: Math.min(maxY, Math.max(-maxY, p.y)) };
    },
    [width, height, box],
  );

  const apply = useCallback(
    (z: number, p: { x: number; y: number }) => {
      const nz = Math.min(MAX_ZOOM, Math.max(1, z));
      const np = nz === 1 ? { x: 0, y: 0 } : clampPan(p, nz);
      zoomRef.current = nz;
      panRef.current = np;
      setZoom(nz);
      zoomTarget.set(nz);
      xTarget.set(np.x);
      yTarget.set(np.y);
    },
    [clampPan, zoomTarget, xTarget, yTarget],
  );

  /** Zooms to `z`, keeping the point under (clientX, clientY) fixed — or the center. */
  const zoomAt = useCallback(
    (z: number, clientX?: number, clientY?: number) => {
      const el = wrapRef.current;
      const nz = Math.min(MAX_ZOOM, Math.max(1, z));
      if (!el || clientX === undefined || clientY === undefined) {
        const k = nz / zoomRef.current;
        apply(nz, { x: panRef.current.x * k, y: panRef.current.y * k });
        return;
      }
      const r = el.getBoundingClientRect();
      const cx = clientX - (r.left + r.width / 2);
      const cy = clientY - (r.top + r.height / 2);
      const k = nz / zoomRef.current;
      apply(nz, { x: cx - (cx - panRef.current.x) * k, y: cy - (cy - panRef.current.y) * k });
    },
    [apply],
  );

  // A new framing (rotation changes the fit size): back to fit.
  useEffect(() => apply(1, { x: 0, y: 0 }), [recipe.rotate, apply]);

  // Wheel / trackpad pinch (arrives as ctrl+wheel). Needs a non-passive listener.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.ctrlKey ? 0.01 : 0.0018; // pinch deltas are small; wheel notches are ±100
      zoomAt(zoomRef.current * Math.exp(-e.deltaY * step), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // Pan by dragging anywhere that isn't the crop frame (it stops its own events).
  const panDrag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (zoomRef.current <= 1 || e.button === 2) return;
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      // Capture is a nicety (keeps panning when the pointer leaves); panning works without it.
    }
    panDrag.current = { x: e.clientX, y: e.clientY, px: panRef.current.x, py: panRef.current.y };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = panDrag.current;
    if (!d) return;
    apply(zoomRef.current, { x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y });
  };
  const onPointerUp = () => {
    panDrag.current = null;
  };

  /** "100%": one photo pixel per screen pixel. */
  const actualZoom = 1 / fitScale / Math.min(window.devicePixelRatio || 1, 2);
  const toggleActual = (clientX?: number, clientY?: number) =>
    zoomRef.current > 1.01 ? apply(1, { x: 0, y: 0 }) : zoomAt(Math.max(1, actualZoom), clientX, clientY);

  // Keyboard: Ctrl + = / − / 0 (fit) / 1 (100%).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key === "=" || e.key === "+") zoomAt(zoomRef.current * 1.5);
      else if (e.key === "-") zoomAt(zoomRef.current / 1.5);
      else if (e.key === "0") apply(1, { x: 0, y: 0 });
      else if (e.key === "1") zoomAt(Math.max(1, actualZoom));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomAt, apply, actualZoom]);

  // Render; the backing store grows with zoom so zoomed-in pixels stay sharp.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !renderer.current || !ready) return;
    // Same factor on both axes, capped so neither side exceeds 4096 px.
    const k = Math.min(Math.min(window.devicePixelRatio || 1, 2) * zoom, 4096 / width, 4096 / height);
    canvas.width = Math.max(1, Math.round(width * k));
    canvas.height = Math.max(1, Math.round(height * k));
    renderer.current.render(recipe, bypass);
  }, [recipe, bypass, width, height, ready, zoom]);

  const percent = Math.round(fitScale * zoom * Math.min(window.devicePixelRatio || 1, 2) * 100);

  return (
    <div
      ref={wrapRef}
      className="studio-canvas"
      data-zoomed={zoom > 1}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={(e) => {
        if ((e.target as Element).closest(".crop-rect")) return;
        toggleActual(e.clientX, e.clientY);
      }}
    >
      {glError ? (
        <p className="canvas-message">Live preview needs WebGL2, which isn’t available here ({glError}).</p>
      ) : (
        <motion.div
          className="canvas-frame"
          style={{ width, height, scale, x, y, "--zoom": zoom } as never}
          data-ready={ready}
        >
          <canvas ref={canvasRef} style={{ width, height }} />
          {recipe.crop && ready && (
            <CropFrame crop={recipe.crop} width={width} height={height} full={full} aspect={aspect} onChange={onCrop} />
          )}
        </motion.div>
      )}
      {!ready && !glError && <div className="canvas-loading" aria-label="Loading photo" />}

      {ready && !glError && (
        <div className="zoom-controls" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <button className="zoom-button" aria-label="Zoom out" title={shortcut("Zoom out (Ctrl −)")} disabled={zoom <= 1} onClick={() => zoomAt(zoomRef.current / 1.5)}>
            <Minus size={14} />
          </button>
          <button className="zoom-value" title={shortcut("Toggle fit / 100% (Ctrl 0 / Ctrl 1)")} onClick={() => toggleActual()}>
            {percent}%
          </button>
          <button className="zoom-button" aria-label="Zoom in" title={shortcut("Zoom in (Ctrl +)")} disabled={zoom >= MAX_ZOOM} onClick={() => zoomAt(zoomRef.current * 1.5)}>
            <Plus size={14} />
          </button>
          <button className="zoom-button" aria-label="Fit to screen" title={shortcut("Fit (Ctrl 0)")} disabled={zoom === 1} onClick={() => apply(1, { x: 0, y: 0 })}>
            <Maximize size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

type Handle = "move" | "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

export function CropFrame({
  crop,
  width,
  height,
  full,
  aspect,
  onChange,
}: {
  crop: CropRect;
  width: number;
  height: number;
  full: { w: number; h: number };
  aspect: number | null;
  onChange: (crop: CropRect, commit: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ handle: Handle; start: { x: number; y: number }; crop: CropRect; last: CropRect } | null>(null);

  const toNorm = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };

  const begin = (handle: Handle) => (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { handle, start: toNorm(e), crop, last: crop };
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toNorm(e);
    const c0 = d.crop;
    let next: CropRect;

    const minW = 32 / width;
    const minH = 32 / height;
    if (d.handle === "n" || d.handle === "s" || d.handle === "e" || d.handle === "w") {
      // One edge: it follows the pointer; a locked shape grows evenly on the other axis.
      const vertical = d.handle === "n" || d.handle === "s";
      const dir = d.handle === "s" || d.handle === "e" ? 1 : -1;
      if (vertical) {
        const ay = dir > 0 ? c0.y : c0.y + c0.height;
        let h = Math.min(Math.max((Math.min(Math.max(p.y, 0), 1) - ay) * dir, minH), dir > 0 ? 1 - ay : ay);
        let w = c0.width;
        let x = c0.x;
        if (aspect) {
          const cx = c0.x + c0.width / 2;
          const maxW = 2 * Math.min(cx, 1 - cx);
          w = (h * full.h * aspect) / full.w;
          if (w > maxW) {
            w = maxW;
            h = (w * full.w) / aspect / full.h;
          }
          x = cx - w / 2;
        }
        next = { x, y: dir > 0 ? ay : ay - h, width: w, height: h };
      } else {
        const ax = dir > 0 ? c0.x : c0.x + c0.width;
        let w = Math.min(Math.max((Math.min(Math.max(p.x, 0), 1) - ax) * dir, minW), dir > 0 ? 1 - ax : ax);
        let h = c0.height;
        let y = c0.y;
        if (aspect) {
          const cy = c0.y + c0.height / 2;
          const maxH = 2 * Math.min(cy, 1 - cy);
          h = (w * full.w) / aspect / full.h;
          if (h > maxH) {
            h = maxH;
            w = (h * full.h * aspect) / full.w;
          }
          y = cy - h / 2;
        }
        next = { x: dir > 0 ? ax : ax - w, y, width: w, height: h };
      }
    } else if (d.handle === "move") {
      next = {
        ...c0,
        x: Math.min(Math.max(c0.x + p.x - d.start.x, 0), 1 - c0.width),
        y: Math.min(Math.max(c0.y + p.y - d.start.y, 0), 1 - c0.height),
      };
    } else {
      const dirX = d.handle.includes("e") ? 1 : -1;
      const dirY = d.handle.includes("s") ? 1 : -1;
      const ax = dirX > 0 ? c0.x : c0.x + c0.width;
      const ay = dirY > 0 ? c0.y : c0.y + c0.height;
      const roomX = dirX > 0 ? 1 - ax : ax;
      const roomY = dirY > 0 ? 1 - ay : ay;
      let w = Math.min(Math.max((Math.min(Math.max(p.x, 0), 1) - ax) * dirX, minW), roomX);
      let h = Math.min(Math.max((Math.min(Math.max(p.y, 0), 1) - ay) * dirY, minH), roomY);
      if (aspect) {
        // Keep the pixel aspect: fit inside the box the pointer spans, then inside the image.
        let wpx = w * full.w;
        let hpx = h * full.h;
        if (wpx / hpx > aspect) wpx = hpx * aspect;
        else hpx = wpx / aspect;
        const fit = Math.min(1, (roomX * full.w) / wpx, (roomY * full.h) / hpx);
        w = Math.max((wpx * fit) / full.w, minW);
        h = Math.max((hpx * fit) / full.h, minH);
      }
      next = { x: dirX > 0 ? ax : ax - w, y: dirY > 0 ? ay : ay - h, width: w, height: h };
    }
    d.last = next;
    onChange(next, false);
  };

  const end = () => {
    const d = drag.current;
    drag.current = null;
    if (d && d.last !== d.crop) onChange(d.last, true);
  };

  const style = {
    left: crop.x * width,
    top: crop.y * height,
    width: crop.width * width,
    height: crop.height * height,
  };

  return (
    <div ref={ref} className="crop-layer" onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <div className="crop-rect" style={style} onPointerDown={begin("move")}>
        <span className="third v1" />
        <span className="third v2" />
        <span className="third h1" />
        <span className="third h2" />
        {(["nw", "ne", "sw", "se"] as const).map((h) => (
          <span key={h} className={`crop-handle ${h}`} onPointerDown={begin(h)} />
        ))}
        {(["n", "s", "e", "w"] as const).map((h) => (
          <span key={h} className={`crop-edge ${h}`} onPointerDown={begin(h)} />
        ))}
        <span className="crop-size">
          {Math.round(crop.width * full.w)} × {Math.round(crop.height * full.h)}
        </span>
      </div>
    </div>
  );
}
