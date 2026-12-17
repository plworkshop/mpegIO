// Tone curve editor: master RGB + per-channel curves. Click to add a point, drag to move,
// double-click a point to remove it. Endpoints move up and down only.

import { useMemo, useRef, useState } from "react";

import { DIAGONAL, MAX_CURVE_POINTS, curve, isIdentityCurve, type Channel, type Curves, type Point } from "../../lib/curves";

const SIZE = 256;
const HIT = 12; // px (in viewBox units) to grab a point
const MIN_GAP = 0.02;

const CHANNELS: { id: Channel; label: string; color: string }[] = [
  { id: "rgb", label: "RGB", color: "#f5f5f4" },
  { id: "red", label: "R", color: "#ff5d5d" },
  { id: "green", label: "G", color: "#5ee07a" },
  { id: "blue", label: "B", color: "#5ea8ff" },
];

export function CurveEditor({ curves, onChange }: { curves: Curves; onChange: (curves: Curves, commit: boolean) => void }) {
  const [channel, setChannel] = useState<Channel>("rgb");
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ index: number; points: Point[] } | null>(null);
  // Latest curves, so back-to-back gestures never build on a stale render.
  const latest = useRef(curves);
  latest.current = curves;

  const points: Point[] = curves[channel].length >= 2 ? curves[channel] : DIAGONAL;
  const currentPoints = () => (latest.current[channel].length >= 2 ? latest.current[channel] : DIAGONAL);
  const meta = CHANNELS.find((c) => c.id === channel)!;

  const path = useMemo(() => {
    const f = curve(points);
    let d = "";
    for (let i = 0; i <= 64; i++) {
      const x = i / 64;
      d += `${i ? "L" : "M"}${(x * SIZE).toFixed(1)} ${((1 - f(x)) * SIZE).toFixed(1)}`;
    }
    return d;
  }, [points]);

  const toLocal = (e: React.PointerEvent): Point => {
    const r = svgRef.current!.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height));
    return [x, y];
  };

  const set = (next: Point[], commit: boolean) => {
    latest.current = { ...latest.current, [channel]: next };
    onChange(latest.current, commit);
  };

  const nearest = (p: Point, pts: Point[]) => {
    const r = svgRef.current!.getBoundingClientRect();
    const scale = SIZE / r.width;
    let best = -1;
    let bestDist = Infinity;
    pts.forEach(([x, y], i) => {
      const dist = Math.hypot((x - p[0]) * SIZE, (y - p[1]) * SIZE) * scale;
      if (dist < bestDist) {
        best = i;
        bestDist = dist;
      }
    });
    return bestDist <= HIT * 1.6 ? best : -1;
  };

  const down = (e: React.PointerEvent) => {
    const p = toLocal(e);
    const pts = currentPoints();
    let index = nearest(p, pts);
    let next = pts;
    if (index < 0) {
      if (pts.length >= MAX_CURVE_POINTS) return;
      // Insert in x order, away from neighbors.
      const at = pts.findIndex(([x]) => x > p[0]);
      if (at <= 0) return;
      if (p[0] - pts[at - 1][0] < MIN_GAP || pts[at][0] - p[0] < MIN_GAP) return;
      next = [...pts.slice(0, at), p, ...pts.slice(at)];
      index = at;
      set(next, false);
    }
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { index, points: next };
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toLocal(e);
    const pts = d.points.map((q) => [...q] as Point);
    const i = d.index;
    if (i === 0) pts[0] = [0, p[1]];
    else if (i === pts.length - 1) pts[i] = [1, p[1]];
    else {
      const lo = pts[i - 1][0] + MIN_GAP;
      const hi = pts[i + 1][0] - MIN_GAP;
      pts[i] = [Math.min(hi, Math.max(lo, p[0])), p[1]];
    }
    d.points = pts;
    set(pts, false);
  };

  const up = () => {
    if (!drag.current) return;
    set(drag.current.points, true);
    drag.current = null;
  };

  const remove = (e: React.MouseEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    const p: Point = [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
    const pts = currentPoints();
    const i = nearest(p, pts);
    if (i > 0 && i < pts.length - 1) set(pts.filter((_, k) => k !== i), true);
  };

  return (
    <div className="curve-editor">
      <div className="curve-channels" role="radiogroup" aria-label="Curve channel">
        {CHANNELS.map((c) => (
          <button
            key={c.id}
            role="radio"
            aria-checked={channel === c.id}
            className="curve-channel"
            style={{ "--channel": c.color } as React.CSSProperties}
            onClick={() => setChannel(c.id)}
          >
            {c.label}
            {!isIdentityCurve(curves[c.id]) && <span className="curve-dot" aria-hidden />}
          </button>
        ))}
        <button
          className="link quiet curve-reset"
          disabled={isIdentityCurve(curves[channel])}
          onClick={() => set([], true)}
        >
          Reset
        </button>
      </div>

      <svg
        ref={svgRef}
        className="curve-box"
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onDoubleClick={remove}
        role="img"
        aria-label={`${meta.label} curve`}
      >
        {[0.25, 0.5, 0.75].map((t) => (
          <g key={t} className="curve-grid">
            <line x1={t * SIZE} y1={0} x2={t * SIZE} y2={SIZE} />
            <line x1={0} y1={t * SIZE} x2={SIZE} y2={t * SIZE} />
          </g>
        ))}
        <line className="curve-diagonal" x1={0} y1={SIZE} x2={SIZE} y2={0} />
        <path d={path} className="curve-line" style={{ stroke: meta.color }} />
        {points.map(([x, y], i) => (
          <circle
            key={i}
            cx={x * SIZE}
            cy={(1 - y) * SIZE}
            r={5}
            className="curve-point"
            style={{ stroke: meta.color }}
          />
        ))}
      </svg>
    </div>
  );
}
