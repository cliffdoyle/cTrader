import { useEffect, useState } from "react";

export type Theme = "light" | "dark";
const KEY = "nova.theme";
const EVENT = "nova-theme";

export const getTheme = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#0e0e0d" : "#f1f0ec");
  localStorage.setItem(KEY, t);
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function useTheme(): [Theme, () => void] {
  const [t, setT] = useState<Theme>(getTheme);
  useEffect(() => {
    const f = () => setT(getTheme());
    window.addEventListener(EVENT, f);
    return () => window.removeEventListener(EVENT, f);
  }, []);
  return [t, () => setTheme(t === "dark" ? "light" : "dark")];
}

/** Chart colours per theme (canvas cannot read CSS variables). Gold up candles, charcoal down candles. */
export const PALETTE = {
  light: {
    text: "#6f6c64", grid: "rgba(20, 20, 15, 0.045)", up: "#cfb35c", upBorder: "#a88d3b", down: "#2b2b28", downBorder: "#2b2b28",
    wickUp: "#8f8b7d", wickDown: "#2b2b28", accent: "#c9a23f", swing: "#9c998f",
    crosshair: "rgba(20, 20, 15, 0.35)", crosshairLabel: "#161616", volUp: "rgba(201, 162, 63, 0.35)", volDown: "rgba(43, 43, 40, 0.22)",
    labelBg: "rgba(255, 255, 255, 0.97)", labelText: "#161616", handle: "#ffffff", level: "#c9a23f", profile: "rgba(60, 58, 52, 0.22)",
  },
  dark: {
    text: "#a9a69e", grid: "rgba(255, 255, 250, 0.04)", up: "#d4b057", upBorder: "#d4b057", down: "#6d6b65", downBorder: "#8a8880",
    wickUp: "#a39f90", wickDown: "#8a8880", accent: "#d4b057", swing: "#77756e",
    crosshair: "rgba(240, 239, 233, 0.35)", crosshairLabel: "#d4b057", volUp: "rgba(212, 176, 87, 0.32)", volDown: "rgba(140, 138, 130, 0.25)",
    labelBg: "rgba(24, 24, 22, 0.96)", labelText: "#f0efe9", handle: "#181816", level: "#d4b057", profile: "rgba(220, 216, 205, 0.16)",
  },
};
export type Palette = (typeof PALETTE)["light"];
