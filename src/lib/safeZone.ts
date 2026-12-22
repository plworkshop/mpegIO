// Safe zones: the part of a vertical preset's frame that the app's own buttons and captions
// leave free. The margins live with the presets (crates/mpegio-core/data/social-presets.json),
// in pixels of the preset. They are only a guide in the editor, never part of an export.

import { findPreset, type Framing } from "./edit";

/** The zone's edges as fractions of the frame, from its top left. */
export interface SafeZone {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Right of `x` and below `y` is the column of buttons: not free, though inside the edges. */
  notch: { x: number; y: number } | null;
}

export function safeZone(framing: Framing): SafeZone | null {
  const preset = findPreset(framing)?.preset;
  if (!preset?.safe) return null;
  const { width, height, safe } = preset;
  return {
    left: safe.left / width,
    top: safe.top / height,
    right: 1 - safe.right / width,
    bottom: 1 - safe.bottom / height,
    notch: safe.corner ? { x: 1 - safe.corner.width / width, y: 1 - safe.corner.height / height } : null,
  };
}

/** About a pixel: sizes come from rounded pictures. */
const SLACK = 0.001;

/** Right edge of the zone for something that reaches down to `bottom`. */
export function zoneRight(zone: SafeZone, bottom: number): number {
  return zone.notch && bottom > zone.notch.y + SLACK ? zone.notch.x : zone.right;
}

export function insideZone(zone: SafeZone, box: { left: number; top: number; right: number; bottom: number }): boolean {
  return box.left >= zone.left - SLACK && box.top >= zone.top - SLACK && box.bottom <= zone.bottom + SLACK && box.right <= zoneRight(zone, box.bottom) + SLACK;
}

/**
 * Top, middle or bottom of the zone, centred in it. A box wider than the room there gets
 * narrower; `heightOf` tells how tall it is then.
 */
export function placeInZone(zone: SafeZone, where: "top" | "middle" | "bottom", width: number, heightOf: (width: number) => number): { x: number; y: number; width: number } {
  const top = (h: number) => {
    const y = where === "top" ? zone.top : where === "middle" ? (zone.top + zone.bottom - h) / 2 : zone.bottom - h;
    return Math.max(0, Math.min(1 - h, y));
  };
  let w = Math.min(width, zone.right - zone.left);
  let y = top(heightOf(w));
  const right = zoneRight(zone, y + heightOf(w));
  if (w > right - zone.left) {
    w = right - zone.left;
    y = top(heightOf(w));
  }
  return { x: zone.left + (right - zone.left - w) / 2, y, width: w };
}
