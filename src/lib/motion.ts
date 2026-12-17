// Motion tokens (docs/DESIGN.md). Springs everywhere; nothing linear except loops.

import type { Transition } from "motion/react";

export const spring = {
  /** Buttons, chips, selection. */
  snappy: { type: "spring", stiffness: 520, damping: 34 } satisfies Transition,
  /** Cards, panels, layout changes. */
  smooth: { type: "spring", stiffness: 260, damping: 28 } satisfies Transition,
  /** Drop feedback, success. */
  bouncy: { type: "spring", stiffness: 380, damping: 18 } satisfies Transition,
  /** The card → node morph. */
  morph: { type: "spring", stiffness: 170, damping: 24, mass: 0.9 } satisfies Transition,
};

/** Accelerating curve: things "falling into" a target. */
export const easeInto = [0.55, 0, 0.85, 0.35] as const;
/** Decelerating curve: things arriving and settling. */
export const easeOut = [0.16, 1, 0.3, 1] as const;
