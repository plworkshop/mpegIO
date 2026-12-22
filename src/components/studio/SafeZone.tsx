// The safe zone of a social preset over the preview: a dashed line around the free part, and
// plain shapes where the app puts its tabs, buttons and caption. Drawn in the preset's pixels.

import type { SafeZone } from "../../lib/safeZone";

export function SafeZoneGuide({ zone, frame, outside }: { zone: SafeZone; frame: { width: number; height: number }; outside: boolean }) {
  const { width: w, height: h } = frame;
  const [left, top, right, bottom] = [zone.left * w, zone.top * h, zone.right * w, zone.bottom * h];
  const notch = zone.notch && { x: zone.notch.x * w, y: zone.notch.y * h };
  const line = notch
    ? `M${left} ${top}H${right}V${notch.y}H${notch.x}V${bottom}H${left}Z`
    : `M${left} ${top}H${right}V${bottom}H${left}Z`;
  // The buttons stand in the column to the right of the zone, above the caption. Stories have
  // none: their margin is too narrow for a column.
  const column = w - (notch?.x ?? right);
  const buttons = column >= 120 ? [0, 1, 2, 3] : [];
  const rail = w - column / 2;
  const first = (notch?.y ?? h / 2) + 74;
  const caption = bottom + (h - bottom) * 0.56;
  const margin = Math.max(left, 48);
  return (
    <>
      <svg className="safe-zone" viewBox={`0 0 ${w} ${h}`} data-outside={outside || undefined} aria-hidden>
        <g className="safe-ui">
          <rect x={w / 2 - 232} y={top * 0.5 - 14} width={204} height={28} rx={14} />
          <rect x={w / 2 + 28} y={top * 0.5 - 14} width={204} height={28} rx={14} />
          {buttons.map((i) => (
            <rect key={i} x={rail - 44} y={first + i * 150 - 44} width={88} height={88} rx={i === 0 ? 44 : 28} />
          ))}
          <rect x={margin} y={caption} width={300} height={34} rx={17} />
          <rect x={margin} y={caption + 66} width={600} height={26} rx={13} />
          <rect x={margin} y={caption + 116} width={440} height={26} rx={13} />
        </g>
        <path className="safe-line-under" d={line} />
        <path className="safe-line" d={line} />
      </svg>
      <span className="safe-note" role="status" style={{ left: `${zone.left * 100}%`, top: `${zone.top * 100}%` }}>
        {outside && <span>Text outside the safe zone</span>}
      </span>
    </>
  );
}
