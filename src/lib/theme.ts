// Applies the theme preference: sets data-theme on <html> ("dark" | "light"), following
// the OS setting when the preference is "system".

import { setWindowBackground } from "./platform";
import type { ThemePreference } from "./types";

const media = window.matchMedia("(prefers-color-scheme: light)");
let current: ThemePreference = "dark";

function resolve(pref: ThemePreference): "dark" | "light" {
  if (pref === "system") return media.matches ? "light" : "dark";
  return pref;
}

function paint() {
  const theme = resolve(current);
  document.documentElement.dataset.theme = theme;
  setWindowBackground(theme === "light" ? "#d8d8d5" : "#0a0a0b");
}

media.addEventListener("change", () => current === "system" && paint());

export function applyTheme(pref: ThemePreference) {
  current = pref;
  paint();
}
