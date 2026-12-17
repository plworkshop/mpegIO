// A row you can drag (or wheel) sideways, phone-style: it follows the pointer, keeps gliding a
// little after release and slows down smoothly. No scrollbar; the element gets data-start /
// data-end ("more this way") so its edges can fade. A drag never counts as a click.

import { useCallback, useEffect, useRef } from "react";

export function useDragScroll<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);

  const updateEdges = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.dataset.start = el.scrollLeft > 2 ? "more" : "";
    el.dataset.end = el.scrollLeft < el.scrollWidth - el.clientWidth - 2 ? "more" : "";
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let glide = 0;
    let velocity = 0;
    let target: number | null = null;
    let drag: { x: number; left: number; lastX: number; lastT: number; moved: boolean; id: number } | null = null;
    let swallowClick = false;
    const max = () => el.scrollWidth - el.clientWidth;

    const stop = () => {
      cancelAnimationFrame(glide);
      glide = 0;
    };
    // Momentum after a fling, or easing toward a wheel / scroll-into-view target.
    const animate = () => {
      stop();
      let last = performance.now();
      const step = (now: number) => {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        if (target !== null) {
          const d = target - el.scrollLeft;
          el.scrollLeft += d * Math.min(1, dt * 14);
          if (Math.abs(d) < 0.5) {
            el.scrollLeft = target;
            target = null;
          }
        } else {
          el.scrollLeft += velocity * dt;
          velocity *= Math.exp(-dt * 5.5);
          if (el.scrollLeft <= 0 || el.scrollLeft >= max()) velocity = 0;
        }
        updateEdges();
        if (target !== null || Math.abs(velocity) > 12) glide = requestAnimationFrame(step);
        else glide = 0;
      };
      glide = requestAnimationFrame(step);
    };

    const down = (e: PointerEvent) => {
      if (e.button !== 0 || max() <= 0) return;
      stop();
      target = null;
      drag = { x: e.clientX, left: el.scrollLeft, lastX: e.clientX, lastT: performance.now(), moved: false, id: e.pointerId };
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        el.setPointerCapture(e.pointerId);
        el.dataset.dragging = "true";
      }
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastT) / 1000;
      velocity = 0.8 * velocity + 0.2 * (-(e.clientX - drag.lastX) / dt);
      drag.lastX = e.clientX;
      drag.lastT = now;
      // A soft give past either end.
      let left = drag.left - dx;
      if (left < 0) left = left / 3;
      if (left > max()) left = max() + (left - max()) / 3;
      el.scrollLeft = left;
      updateEdges();
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const moved = drag.moved;
      drag = null;
      el.dataset.dragging = "";
      if (moved) {
        swallowClick = true;
        animate();
      }
    };
    const click = (e: MouseEvent) => {
      if (swallowClick) {
        e.stopPropagation();
        e.preventDefault();
        swallowClick = false;
      }
    };
    const wheel = (e: WheelEvent) => {
      if (max() <= 0) return;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!delta) return;
      e.preventDefault();
      target = Math.min(max(), Math.max(0, (target ?? el.scrollLeft) + delta));
      animate();
    };
    const resize = new ResizeObserver(updateEdges);
    resize.observe(el);
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("click", click, true);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", updateEdges, { passive: true });
    updateEdges();
    return () => {
      stop();
      resize.disconnect();
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("click", click, true);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", updateEdges);
    };
  }, [updateEdges]);

  /** Glides so that `child` is fully in view. */
  const reveal = useCallback((child: HTMLElement | null) => {
    const el = ref.current;
    if (!el || !child) return;
    const left = child.offsetLeft - el.offsetLeft;
    const right = left + child.offsetWidth;
    const pad = 24;
    let to = el.scrollLeft;
    if (left - pad < el.scrollLeft) to = left - pad;
    else if (right + pad > el.scrollLeft + el.clientWidth) to = right + pad - el.clientWidth;
    to = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, to));
    if (Math.abs(to - el.scrollLeft) > 1) el.scrollTo({ left: to, behavior: "smooth" });
  }, []);

  return { ref, reveal };
}
