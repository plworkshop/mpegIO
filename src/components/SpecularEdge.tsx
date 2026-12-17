// A glass edge that catches light: a thin ring whose specular highlight glides around the
// border toward the cursor (anywhere in the window), with a fainter counter-glint opposite.
// Rendered as an overlay inside a positioned, rounded parent. Updates CSS variables in a
// rAF loop — no React re-renders while the pointer moves.

import { useEffect, useRef } from "react";

import "./SpecularEdge.css";

export function SpecularEdge({ tone = "light" }: { tone?: "light" | "accent" }) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    const host = el?.parentElement;
    if (!el || !host) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let pointer: { x: number; y: number } | null = null;
    let angle = 315; // resting light: from the top-left
    let strength = 0.35;
    let frame = 0;

    const tick = () => {
      frame = 0;
      const rect = host.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let targetAngle = 315;
      let targetStrength = 0.35;
      if (pointer) {
        const dx = pointer.x - cx;
        const dy = pointer.y - cy;
        // CSS conic angles start at 12 o'clock and run clockwise.
        targetAngle = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
        // Brighter as the cursor approaches; full strength over the card.
        const reach = Math.max(rect.width, rect.height);
        const distance = Math.hypot(dx / (rect.width / 2), dy / (rect.height / 2));
        targetStrength = distance <= 1 ? 1 : Math.max(0.35, 1 - (Math.hypot(dx, dy) - reach / 2) / (reach * 1.6));
      }
      // Glide: ease toward the target along the shortest way around the circle.
      const delta = ((targetAngle - angle + 540) % 360) - 180;
      angle += reduceMotion ? delta : delta * 0.14;
      strength += reduceMotion ? targetStrength - strength : (targetStrength - strength) * 0.12;
      el.style.setProperty("--spec-angle", `${angle.toFixed(2)}deg`);
      el.style.setProperty("--spec-strength", strength.toFixed(3));
      if (Math.abs(delta) > 0.1 || Math.abs(targetStrength - strength) > 0.002) {
        frame = requestAnimationFrame(tick);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const onMove = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      schedule();
    };
    const onDrag = (e: DragEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      schedule();
    };
    const onLeave = () => {
      pointer = null;
      schedule();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("dragover", onDrag);
    document.documentElement.addEventListener("pointerleave", onLeave);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("dragover", onDrag);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return (
    <span ref={ref} className="specular-edge" data-tone={tone} aria-hidden>
      <span className="specular-shine" />
    </span>
  );
}
