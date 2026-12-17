// How a photo or video is framed: Original, Free crop, or a social-network size — one row of
// platforms and a two-column grid of size tiles, always in view.

import { useState } from "react";

import { useDragScroll } from "../../lib/useDragScroll";

import { findPreset, platforms, type Framing } from "../../lib/edit";

export function FramingPicker({ framing, onChoose }: { framing: Framing; onChoose: (f: Framing) => void }) {
  const active = findPreset(framing);
  const [platformId, setPlatformId] = useState(active?.platform.id ?? platforms[0].id);
  const platform = platforms.find((p) => p.id === platformId) ?? platforms[0];
  // The platforms: one row you can drag or wheel sideways.
  const row = useDragScroll<HTMLDivElement>();

  return (
    <div className="framing">
      <div className="framing-row">
        <button className="chip" aria-pressed={framing.kind === "original"} onClick={() => onChoose({ kind: "original" })}>
          Original
        </button>
        <button className="chip" aria-pressed={framing.kind === "free"} onClick={() => onChoose({ kind: "free" })}>
          Free
        </button>
      </div>
      <div className="social-panel">
        <div ref={row.ref} className="platforms" role="tablist" aria-label="Social network">
          {platforms.map((p) => (
            <button
              key={p.id}
              role="tab"
              aria-selected={platformId === p.id}
              className="platform"
              data-active={active?.platform.id === p.id}
              onClick={(e) => {
                setPlatformId(p.id);
                row.reveal(e.currentTarget);
              }}
            >
              {p.name}
            </button>
          ))}
        </div>
        <ul className="presets">
          {platform.presets.map((s) => {
            const selected = active?.platform.id === platform.id && active.preset.id === s.id;
            const ratio = s.width / s.height;
            return (
              <li key={s.id}>
                <button
                  className="preset"
                  aria-pressed={selected}
                  title={`${s.label} · ${s.width} × ${s.height}`}
                  onClick={() => onChoose({ kind: "preset", platformId: platform.id, presetId: s.id })}
                >
                  <span className="preset-shape" aria-hidden>
                    <span style={ratio >= 1 ? { width: 20, height: 20 / ratio } : { width: 20 * ratio, height: 20 }} />
                  </span>
                  <span className="preset-text">
                    <span className="preset-label">{s.label}</span>
                    <span className="preset-size">
                      {s.width}×{s.height}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
