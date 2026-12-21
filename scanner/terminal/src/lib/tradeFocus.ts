import type { JournalTrade } from "../types";

/** A trade opened on the chart from the Trades list (this browser tab only): the chart draws its entry / SL / TP and a
 * live bar with "Back to trades", which returns to the page it came from. */
export type TradeFocus = { id: number; symbol: string; dir: "long" | "short"; entry: number; sl: number | null; tp: number | null; opened: number;
  from: string };

const KEY = "nova.focus";

export function openTradeOnChart(t: JournalTrade) {
  if (t.entry == null) return;
  const f: TradeFocus = { id: t.id, symbol: t.symbol, dir: t.dir, entry: t.entry, sl: t.sl ?? t.plan.sl, tp: t.tp ?? t.plan.tp, opened: t.opened,
    from: window.location.hash || "#/automation" };
  sessionStorage.setItem(KEY, JSON.stringify(f));
  localStorage.setItem("nova.sym", t.symbol);
  localStorage.setItem("nova.tf", "m5");
  window.location.hash = "#/charts";
}

export function tradeFocus(): TradeFocus | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) || "null");
  } catch {
    return null;
  }
}

export function leaveTradeFocus(back = true) {
  const f = tradeFocus();
  sessionStorage.removeItem(KEY);
  if (back) window.location.hash = f?.from && !f.from.startsWith("#/charts") ? f.from : "#/automation";
}
