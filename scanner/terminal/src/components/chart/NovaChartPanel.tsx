import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CalendarSearch, Camera, ClipboardCopy, Layers as LayersIcon, Loader2, Maximize2, Minimize2, Sparkles } from "lucide-react";
import { api } from "../../api";
import type { Bar, Highlight, PriceAlert, Quote, SymbolInfo, TF } from "../../types";
import { TF_SEC, bucket, fmtPrice, nyOffset, nyZoneTag } from "../../lib/time";
import { ema } from "../../lib/indicators";
import { PALETTE, useTheme, type Palette } from "../../lib/theme";
import { NovaChart, STYLES, type ChartInfo, type Layers, type Overlay, type ScaleMode } from "../../chart/nova/novaChart";
import type { Drawing } from "./drawings";
import { ToolIcon } from "./ToolIcon";

const TFS: TF[] = ["m1", "m5", "m15", "m30", "h1", "h4", "d1", "w1"];
const TF_SHORT: Record<TF, string> = { m1: "1m", m5: "5m", m15: "15m", m30: "30m", h1: "1h", h4: "4h", d1: "1d", w1: "1w" };
const EMA_COLORS: Record<number, string> = { 20: "#c9a23f", 50: "#4a7fb0", 200: "#8c6bc2" };
type Ind = { vol: boolean; swings: boolean; sessions: boolean; ema20: boolean; ema50: boolean; ema200: boolean; pdhl: boolean };
const IND_DEFAULT: Ind = { vol: true, swings: true, sessions: true, ema20: false, ema50: false, ema200: false, pdhl: true };
const IND_LABEL: Record<keyof Ind, string> = {
  vol: "Volume pane", swings: "Swing points", sessions: "Session breaks (17:00 NY)", ema20: "EMA 20", ema50: "EMA 50", ema200: "EMA 200", pdhl: "Previous day high / low",
};
const PAGE = 1500;

type View = { style: number; mode: ScaleMode; inverted: boolean; magnet: boolean; volH: number };
const VIEW_DEFAULT: View = { style: 0, mode: 0, inverted: false, magnet: false, volH: 96 };
function loadJson<T>(key: string, dflt: T): T {
  try {
    return { ...dflt, ...JSON.parse(localStorage.getItem(key) || "{}") };
  } catch {
    return dflt;
  }
}

/** Fractal swing highs/lows (3 candles each side), marked at the candle's middle. */
function swings(bars: Bar[], color: string, half: number): Overlay[] {
  const out: Overlay[] = [];
  for (let i = 3; i < bars.length - 3; i++) {
    let hi = true, lo = true;
    for (let k = i - 3; k <= i + 3; k++) {
      if (k === i) continue;
      if (bars[k].high >= bars[i].high) hi = false;
      if (bars[k].low <= bars[i].low) lo = false;
    }
    if (hi) out.push({ kind: "marker", t: bars[i].time + half, p: bars[i].high, text: "", color, below: false });
    if (lo) out.push({ kind: "marker", t: bars[i].time + half, p: bars[i].low, text: "", color, below: true });
  }
  return out;
}

/** The scanner's highlight (AI review / setup checklist) as overlays. */
function highlightOverlays(h: Highlight | null, p: Palette, t0: number, t1: number): Overlay[] {
  if (!h) return [];
  const gold = p.accent;
  switch (h.type) {
    case "zone":
    case "range":
      return [{ kind: "rect", t0, t1, p0: h.low, p1: h.high, fill: `${gold}2a`, stroke: gold, label: h.label, fit: true }];
    case "level":
      return [{ kind: "hline", p: h.price, color: gold, width: 1.5, label: h.label, tag: true }];
    case "position": {
      const out: Overlay[] = [{ kind: "rect", t0, t1, p0: h.entry, p1: h.stop, fill: "#d1434326" }];
      if (h.target) out.push({ kind: "rect", t0, t1, p0: h.entry, p1: h.target, fill: "#1f9d5526" });
      out.push({ kind: "hline", p: h.entry, color: p.labelText, tag: true, label: "Entry" });
      return out;
    }
  }
}

/** New York wall clock "YYYY-MM-DDTHH:MM" → unix seconds. */
function nyLocalToUnix(s: string): number | null {
  const ms = Date.parse(`${s}:00Z`);
  if (Number.isNaN(ms)) return null;
  const local = ms / 1000;
  let t = local - nyOffset(local);
  t = local - nyOffset(t);
  return t;
}

type Props = {
  sym: SymbolInfo;
  tf: TF;
  setTf: (tf: TF) => void;
  quote?: Quote;
  highlight: Highlight | null;
  onSelection: (d: Drawing | null) => void;
  onDrawings: (items: Drawing[]) => void;
  left: ReactNode;
  headExtra?: ReactNode;
  overlay?: ReactNode;
  bottomRight?: ReactNode;
  aiOpen: boolean;
  onAI: () => void;
  alerts?: PriceAlert[];
};

/** Terminal chart on the Nova engine (Rust → WebAssembly). Phase 1: styles, scales, panes, interaction, live data. */
export function NovaChartPanel({ sym, tf, setTf, quote, highlight, onSelection, onDrawings, left, headExtra, overlay, bottomRight, aiOpen, onAI, alerts }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overRef = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<NovaChart | null>(null);
  const barsRef = useRef<Bar[]>([]);
  const pdRef = useRef<{ high: number; low: number } | null>(null);
  const lastLines = useRef<(number | null)[]>([]);
  const olderRef = useRef({ done: false });
  const olderP = useRef<Promise<boolean> | null>(null);
  const frame = useRef(0);
  const layersDirty = useRef(true);
  const mouse = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<{ kind: "plot" | "price" | "time" | "split"; x: number; y: number; pane?: number; h?: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<ChartInfo | null>(null);
  const [ind, setInd] = useState<Ind>(() => loadJson("nova.ind", IND_DEFAULT));
  const [view, setView] = useState<View>(() => loadJson("nova.view", VIEW_DEFAULT));
  const [menu, setMenu] = useState<"ind" | "style" | "goto" | null>(null);
  const [gotoVal, setGotoVal] = useState("");
  const [full, setFull] = useState(false);
  const [auto, setAuto] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [paneTops, setPaneTops] = useState<number[]>([]);
  const topsKey = useRef("");
  const [theme] = useTheme();
  const pal = PALETTE[theme];
  const state = useRef({ ind, view, pal, highlight, alerts, sym, tf });
  state.current = { ind, view, pal, highlight, alerts, sym, tf };

  const flash = (s: string) => {
    setToast(s);
    window.setTimeout(() => setToast(null), 1800);
  };

  /** Lines, panes and overlays from the bars and the switches. */
  const buildLayers = useCallback((): Layers => {
    const { ind, view, pal, highlight, alerts, sym } = state.current;
    const bars = barsRef.current;
    const lines = [20, 50, 200].filter((n) => ind[`ema${n}` as keyof Ind]).map((n) => {
      const vals: (number | null)[] = new Array(bars.length).fill(null);
      const e = ema(bars, n);
      const off = bars.length - e.length;
      e.forEach((v, k) => (vals[off + k] = v.value));
      return { values: vals, color: EMA_COLORS[n], width: 1.4 };
    });
    lastLines.current = lines.map((l) => l.values[l.values.length - 1] ?? null);
    const overlays: Overlay[] = [];
    if (ind.swings) overlays.push(...swings(bars, pal.swing, TF_SEC[state.current.tf] / 2));
    if (ind.pdhl && pdRef.current) {
      overlays.push({ kind: "hline", p: pdRef.current.high, color: pal.swing, dash: true, label: "PDH", tag: true, fit: false });
      overlays.push({ kind: "hline", p: pdRef.current.low, color: pal.swing, dash: true, label: "PDL", tag: true, fit: false });
    }
    for (const a of (alerts || []).filter((a) => a.active && a.symbol === sym.symbol)) {
      overlays.push({ kind: "hline", p: a.price, color: pal.accent, dash: true, label: "Alert", tag: true, fit: false });
    }
    if (bars.length) {
      const t1 = bars[bars.length - 1].time + 20 * TF_SEC[state.current.tf];
      overlays.push(...highlightOverlays(highlight, pal, bars[Math.max(0, bars.length - 120)].time, t1));
    }
    return { lines, overlays, panes: ind.vol ? [{ kind: "volume", height: view.volH }] : [] };
  }, []);

  const drawOverlay = useCallback(() => {
    const c = overRef.current, ch = chartRef.current;
    if (!c || !ch) return;
    const ctx = c.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(c.width / Math.max(1, c.clientWidth), 0, 0, c.height / Math.max(1, c.clientHeight), 0, 0);
    const m = mouse.current;
    if (!m || (drag.current && drag.current.kind !== "plot")) return;
    const info = ch.info(m.x, m.y, state.current.view.magnet);
    setHover(info);
    if (!info || m.x > info.plot_w || m.y > info.total_h) return;
    const p = state.current.pal;
    ctx.strokeStyle = p.crosshair;
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    const tops = [0, ...info.pane_tops, info.total_h];
    const k = info.pane + 1;
    const y = Math.round(info.y) + 0.5;
    ctx.beginPath();
    ctx.moveTo(Math.round(info.x) + 0.5, 0);
    ctx.lineTo(Math.round(info.x) + 0.5, info.total_h);
    if (info.y >= tops[k] && info.y <= tops[k + 1]) {
      ctx.moveTo(0, y);
      ctx.lineTo(info.plot_w, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = "600 11px 'Inter Variable', Inter, sans-serif";
    ctx.textBaseline = "middle";
    const label = (text: string, x: number, yy: number, w: number, center: boolean) => {
      ctx.fillStyle = p.crosshairLabel;
      ctx.beginPath();
      ctx.roundRect(x, yy - 10, w, 20, 4);
      ctx.fill();
      ctx.fillStyle = theme === "dark" ? "#121211" : "#ffffff";
      ctx.fillText(text, center ? x + (w - ctx.measureText(text).width) / 2 : x + 7, yy);
    };
    label(info.price, info.plot_w + 2, info.y, 68, false);
    const tw = ctx.measureText(info.time).width + 18;
    label(info.time, Math.min(Math.max(info.x - tw / 2, 0), info.plot_w - tw), info.total_h + 14, tw, true);
  }, [theme]);

  const schedule = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const ch = chartRef.current;
      if (!ch) return;
      if (layersDirty.current) {
        layersDirty.current = false;
        ch.setLayers(buildLayers());
      }
      ch.render();
      setAuto(ch.autoScale);
      const lay = ch.info(-1, -1);
      const key = JSON.stringify(lay?.pane_tops ?? []);
      if (key !== topsKey.current) {
        topsKey.current = key;
        setPaneTops(lay?.pane_tops ?? []);
      }
      drawOverlay();
      // older history when the left edge comes close
      if (barsRef.current.length && !olderP.current && !olderRef.current.done && ch.firstVisible() < 40) loadOlder();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildLayers, drawOverlay]);
  const relayer = useCallback(() => {
    layersDirty.current = true;
    schedule();
  }, [schedule]);

  /** One page of older history; concurrent callers share the request in flight. */
  const loadOlder = useCallback((): Promise<boolean> => {
    if (olderP.current) return olderP.current;
    const st = olderRef.current, ch = chartRef.current, bars = barsRef.current;
    if (st.done || !ch || !bars.length) return Promise.resolve(false);
    const symAt = state.current.sym.symbol, tfAt = state.current.tf;
    const p = (async () => {
      const r = await api.get<{ bars: Bar[] }>(`/bars/${symAt}/${tfAt}?n=${PAGE}&before=${bars[0].time}`);
      if (symAt !== state.current.sym.symbol || tfAt !== state.current.tf) return false;
      const older = r.bars.filter((b) => b.time < barsRef.current[0].time);
      if (!older.length) {
        st.done = true;
        return false;
      }
      barsRef.current = [...older, ...barsRef.current];
      ch.setBars(barsRef.current, TF_SEC[tfAt]); // the view is anchored to the newest bar, so it does not jump
      relayer();
      return true;
    })().catch(() => false).finally(() => {
      olderP.current = null;
    });
    olderP.current = p;
    return p;
  }, [relayer]);

  // engine (once), following the card size
  useEffect(() => {
    let off = false, ro: ResizeObserver | null = null;
    const el = boxRef.current!;
    const size = () => ({ w: Math.max(50, Math.floor(el.clientWidth)), h: Math.max(50, Math.floor(el.clientHeight)), dpr: window.devicePixelRatio || 1 });
    const s = size();
    NovaChart.create(baseRef.current!, s.w, s.h, s.dpr).then((ch) => {
      if (off) return ch.dispose();
      chartRef.current = ch;
      ch.setDark(document.documentElement.dataset.theme === "dark");
      ro = new ResizeObserver(() => {
        const z = size();
        ch.resize(z.w, z.h, z.dpr);
        const o = overRef.current!;
        o.width = Math.round(z.w * z.dpr);
        o.height = Math.round(z.h * z.dpr);
        o.style.width = `${z.w}px`;
        o.style.height = `${z.h}px`;
        schedule();
      });
      ro.observe(el);
      setReady(true);
    }).catch((e) => setError(`Chart engine failed to load: ${e}`));
    return () => {
      off = true;
      ro?.disconnect();
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      chartRef.current?.dispose();
      chartRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // bars for symbol / timeframe (+ drawings so the AI review still sees them)
  useEffect(() => {
    const ch = chartRef.current;
    if (!ready || !ch) return;
    let cancelled = false;
    olderRef.current = { done: false };
    setLoading(true);
    setError(null);
    onSelection(null);
    api.get<{ items: Drawing[] }>(`/drawings/${sym.symbol}`).then((r) => !cancelled && onDrawings(r.items)).catch(() => {});
    api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/${tf}?n=${PAGE}`)
      .then((r) => {
        if (cancelled) return;
        barsRef.current = r.bars;
        ch.setBars(r.bars, TF_SEC[tf]);
        ch.setSymbol(sym.symbol, sym.digits);
        ch.resetView();
        relayer();
        if (!r.bars.length) setError("No candles for this market / timeframe yet");
      })
      .catch((e) => !cancelled && setError(String(e.message || e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, sym.symbol, tf]);

  // previous day high / low
  useEffect(() => {
    let cancelled = false;
    pdRef.current = null;
    if (ind.pdhl) {
      api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/d1?n=3`).then((r) => {
        const prev = r.bars[r.bars.length - 2];
        if (!cancelled && prev) {
          pdRef.current = { high: prev.high, low: prev.low };
          relayer();
        }
      }).catch(() => {});
    }
    relayer();
    return () => {
      cancelled = true;
    };
  }, [sym.symbol, ind.pdhl, relayer]);

  // settings
  useEffect(() => {
    localStorage.setItem("nova.ind", JSON.stringify(ind));
    localStorage.setItem("nova.view", JSON.stringify(view));
    const ch = chartRef.current;
    if (!ch) return;
    ch.setStyle(view.style);
    ch.setScale(view.mode, view.inverted);
    ch.setFlags(ind.sessions, false);
    relayer();
  }, [ind, view, ready, relayer]);
  useEffect(() => {
    chartRef.current?.setDark(theme === "dark");
    relayer();
  }, [theme, relayer]);
  useEffect(relayer, [alerts, highlight, relayer]);

  // live forming candle from the quote stream
  useEffect(() => {
    const ch = chartRef.current, bars = barsRef.current;
    if (!ch || !quote?.bid || !quote.t || !bars.length) return;
    const t = Date.parse(quote.t) / 1000;
    const b0 = bucket(t, tf);
    const last = bars[bars.length - 1];
    if (b0 < last.time) return;
    let bar: Bar;
    if (b0 === last.time) {
      bar = { ...last, high: Math.max(last.high, quote.bid), low: Math.min(last.low, quote.bid), close: quote.bid };
      bars[bars.length - 1] = bar;
    } else {
      bar = { time: b0, open: quote.bid, high: quote.bid, low: quote.bid, close: quote.bid, volume: 0 };
      bars.push(bar);
    }
    ch.updateLast(bar);
    relayer();
  }, [quote?.bid, quote?.t, tf, relayer]);

  // ---- pointer interaction ----
  const pos = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const zoneAt = (x: number, y: number) => {
    const info = chartRef.current?.info(x, y);
    if (!info) return { kind: "plot" as const };
    const split = info.pane_tops.findIndex((t) => Math.abs(y - t) <= 4);
    if (split >= 0 && x < info.plot_w) return { kind: "split" as const, pane: split };
    if (y > info.total_h) return { kind: "time" as const };
    if (x > info.plot_w) return { kind: (y < info.plot_h ? "price" : "none") as "price" | "none" };
    return { kind: "plot" as const };
  };
  const cursorFor = (k: string) => ({ split: "row-resize", time: "ew-resize", price: "ns-resize", plot: "crosshair", none: "default" })[k] || "default";

  const onPointerDown = (e: React.PointerEvent) => {
    const p = pos(e);
    pointers.current.set(e.pointerId, p);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    boxRef.current?.focus();
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = Math.hypot(a.x - b.x, a.y - b.y);
      drag.current = null;
      return;
    }
    const z = zoneAt(p.x, p.y);
    if (z.kind === "none") return;
    drag.current = { kind: z.kind, x: p.x, y: p.y, pane: "pane" in z ? z.pane : undefined, h: state.current.view.volH };
    if (z.kind === "plot") boxRef.current!.style.cursor = "grabbing";
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = pos(e);
    mouse.current = p;
    const ch = chartRef.current;
    if (!ch) return;
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, p);
    if (pinch.current !== null && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > 0 && pinch.current > 0) ch.zoom(dist / pinch.current, (a.x + b.x) / 2);
      pinch.current = dist;
      return schedule();
    }
    const d = drag.current;
    if (!d) {
      boxRef.current!.style.cursor = cursorFor(zoneAt(p.x, p.y).kind);
      return drawOverlay();
    }
    const dx = p.x - d.x, dy = p.y - d.y;
    if (d.kind === "plot") {
      ch.pan(dx);
      ch.panPrice(dy);
    } else if (d.kind === "price") ch.stretchPrice(dy);
    else if (d.kind === "time") ch.zoom(Math.exp(dx * 0.008), boxRef.current!.clientWidth - 72);
    else if (d.kind === "split" && d.pane !== undefined) {
      d.h = Math.max(36, (d.h ?? 96) - dy);
      ch.setPaneHeight(d.pane, d.h);
    }
    if (d.kind !== "split") {
      d.x = p.x;
      d.y = p.y;
    } else d.y = p.y;
    schedule();
  };
  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const d = drag.current;
    drag.current = null;
    if (d?.kind === "split" && d.h) setView((v) => ({ ...v, volH: Math.round(d.h!) }));
    if (boxRef.current) boxRef.current.style.cursor = "crosshair";
    drawOverlay();
  };
  const onDoubleClick = (e: React.MouseEvent) => {
    const p = pos(e);
    const z = zoneAt(p.x, p.y).kind;
    const ch = chartRef.current;
    if (!ch) return;
    if (z === "price") ch.resetScale();
    else if (z === "time") ch.resetView();
    schedule();
  };

  // wheel: zoom (pinch on trackpads arrives as ctrl+wheel), horizontal scroll pans; needs a non-passive listener
  useEffect(() => {
    const el = boxRef.current!;
    const onWheel = (e: WheelEvent) => {
      const ch = chartRef.current;
      if (!ch) return;
      e.preventDefault();
      const p = pos(e);
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey) ch.pan(-e.deltaX);
      else {
        const k = e.ctrlKey ? 0.01 : 0.0022;
        ch.zoom(Math.exp(-e.deltaY * k), p.x);
      }
      schedule();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [schedule]);

  const onKey = (e: React.KeyboardEvent) => {
    const ch = chartRef.current;
    if (!ch) return;
    const w = boxRef.current!.clientWidth - 72;
    if (e.key === "ArrowLeft") ch.pan(60);
    else if (e.key === "ArrowRight") ch.pan(-60);
    else if (e.key === "+" || e.key === "=" || e.key === "ArrowUp") ch.zoom(1.15, w);
    else if (e.key === "-" || e.key === "ArrowDown") ch.zoom(1 / 1.15, w);
    else if (e.key === "Home" || (e.altKey && e.key.toLowerCase() === "r")) {
      ch.resetView();
    } else return;
    e.preventDefault();
    schedule();
  };

  // ---- toolbar actions ----
  const exportFrame = (then: (c: HTMLCanvasElement) => void) => {
    const ch = chartRef.current;
    if (!ch) return;
    ch.setFlags(state.current.ind.sessions, true);
    ch.setHover(null);
    ch.render();
    then(ch.canvas);
    ch.setFlags(state.current.ind.sessions, false);
    schedule();
  };
  const fileName = () => `${sym.symbol}-${TF_SHORT[tf]}-${new Date().toISOString().slice(0, 16).replace(":", "")}.png`;
  const screenshot = () =>
    exportFrame((c) => {
      const a = document.createElement("a");
      a.download = fileName();
      a.href = c.toDataURL("image/png");
      a.click();
    });
  const copyImage = () =>
    exportFrame((c) =>
      c.toBlob((blob) => {
        if (!blob || !navigator.clipboard || typeof ClipboardItem === "undefined") return flash("Copy is not supported in this browser");
        navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(() => flash("Chart copied")).catch(() => flash("Copy blocked by the browser"));
      }, "image/png"));
  const goTo = async () => {
    const t = nyLocalToUnix(gotoVal);
    const ch = chartRef.current;
    if (t === null || !ch) return;
    setMenu(null);
    let guard = 0;
    while (barsRef.current.length && barsRef.current[0].time > t && guard++ < 25) {
      if (!(await loadOlder())) break;
    }
    ch.scrollTo(t);
    schedule();
    if (barsRef.current.length && barsRef.current[0].time > t) flash("History starts later than that date");
  };
  const toggleFull = () => {
    if (!document.fullscreenElement) wrapRef.current?.requestFullscreen?.();
    else document.exitFullscreen?.();
  };
  useEffect(() => {
    const f = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);

  // ---- legend ----
  const bars = barsRef.current;
  const lastBar = bars[bars.length - 1];
  const lb = hover?.bar ? { o: hover.bar[0], h: hover.bar[1], l: hover.bar[2], c: hover.bar[3], v: hover.bar[4], pc: hover.prev_c }
    : lastBar ? { o: lastBar.open, h: lastBar.high, l: lastBar.low, c: lastBar.close, v: lastBar.volume, pc: bars[bars.length - 2]?.close ?? lastBar.open } : null;
  const chg = lb ? lb.c - lb.pc : 0;
  const emaOn = [20, 50, 200].filter((n) => ind[`ema${n}` as keyof Ind]);
  const volTop = paneTops[0];

  return (
    <div className="chart-col" ref={wrapRef}>
      <div className="chart-head">
        {left}
        <div className="tf-pill">
          {TFS.map((t) => (
            <button key={t} className={t === tf ? "on" : ""} onClick={() => setTf(t)}>{TF_SHORT[t]}</button>
          ))}
        </div>
        <span className={`live-price ${quote?.live ? "on" : ""}`}>
          <i />{quote?.live ? "Live" : "Delayed"} <b>{fmtPrice(quote?.bid, sym.digits)}</b>
        </span>
        {headExtra}
        <div className="grow" />
        {loading && <Loader2 size={15} className="spin muted" />}
        <div className="dropdown">
          <button className="text-pill" title="Chart style" onClick={() => setMenu(menu === "style" ? null : "style")}>{STYLES[view.style]}</button>
          {menu === "style" && (
            <div className="menu right" onMouseLeave={() => setMenu(null)}>
              {STYLES.map((s, k) => (
                <button key={s} className={`menu-item ${view.style === k ? "on" : ""}`} onClick={() => { setView({ ...view, style: k }); setMenu(null); }}>{s}</button>
              ))}
            </div>
          )}
        </div>
        <div className="tf-pill scale-pill">
          <button className={auto ? "on" : ""} title="Auto-fit the price scale (double-click the price axis)" onClick={() => { chartRef.current?.resetScale(); schedule(); }}>Auto</button>
          <button className={view.mode === 1 ? "on" : ""} title="Logarithmic scale" onClick={() => setView({ ...view, mode: view.mode === 1 ? 0 : 1 })}>Log</button>
          <button className={view.mode === 2 ? "on" : ""} title="Percent change from the first visible bar" onClick={() => setView({ ...view, mode: view.mode === 2 ? 0 : 2 })}>%</button>
          <button className={view.inverted ? "on" : ""} title="Invert the scale" onClick={() => setView({ ...view, inverted: !view.inverted })}>Inv</button>
        </div>
        <div className="dropdown">
          <button className="icon-pill" title="Go to date (New York time)" onClick={() => setMenu(menu === "goto" ? null : "goto")}><CalendarSearch size={15} /></button>
          {menu === "goto" && (
            <div className="menu goto-menu">
              <label className="muted small">Go to (New York time)</label>
              <input type="datetime-local" value={gotoVal} onChange={(e) => setGotoVal(e.target.value)} onKeyDown={(e) => e.key === "Enter" && goTo()} />
              <div className="goto-row">
                <button className="chip-btn on" onClick={goTo}>Go</button>
                <button className="chip-btn" onClick={() => { chartRef.current?.resetView(); schedule(); setMenu(null); }}>Latest</button>
              </div>
            </div>
          )}
        </div>
        <button className="icon-pill" title="Download PNG" onClick={screenshot}><Camera size={15} /></button>
        <button className="icon-pill" title="Copy chart image" onClick={copyImage}><ClipboardCopy size={15} /></button>
        <div className="dropdown">
          <button className="icon-pill" title="Indicators" onClick={() => setMenu(menu === "ind" ? null : "ind")}><LayersIcon size={15} /></button>
          {menu === "ind" && (
            <div className="menu right" onMouseLeave={() => setMenu(null)}>
              {(Object.keys(IND_LABEL) as (keyof Ind)[]).map((k) => (
                <label key={k} className="menu-item">
                  <input type="checkbox" checked={ind[k]} onChange={() => setInd({ ...ind, [k]: !ind[k] })} />
                  <span>{IND_LABEL[k]}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        <button className={`text-pill ${aiOpen ? "on" : ""}`} onClick={onAI}><Sparkles size={14} /> AI review</button>
        <button className="icon-pill" title="Full screen" onClick={toggleFull}>{full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
      </div>

      <div className="chart-card">
        <div className="legend">
          <span className="legend-sym">{sym.symbol}</span>
          <span className="legend-tf">{TF_SHORT[tf]}</span>
          {lb && (
            <span className={`legend-ohlc ${chg >= 0 ? "up" : "down"}`}>
              O <b>{fmtPrice(lb.o, sym.digits)}</b> H <b>{fmtPrice(lb.h, sym.digits)}</b> L <b>{fmtPrice(lb.l, sym.digits)}</b> C{" "}
              <b>{fmtPrice(lb.c, sym.digits)}</b> <i>{chg >= 0 ? "+" : ""}{fmtPrice(chg, sym.digits)} ({lb.pc ? ((chg / lb.pc) * 100).toFixed(2) : "0"}%)</i>
            </span>
          )}
          {emaOn.map((n, k) => (
            <span key={n} className="legend-ema" style={{ color: EMA_COLORS[n] }}>
              EMA {n} <b>{fmtPrice(hover ? hover.lines?.[k] ?? null : lastLines.current[k] ?? null, sym.digits)}</b>
            </span>
          ))}
        </div>
        {ind.vol && volTop !== undefined && (
          <div className="legend pane-legend" style={{ top: volTop + 10 }}>
            <span className="legend-tf">Vol</span> <b>{lb ? Math.round(lb.v).toLocaleString() : "—"}</b>
          </div>
        )}
        {overlay}
        {error && <div className="chart-msg">{error}</div>}
        {toast && <div className="chart-toast">{toast}</div>}
        <div className="chart-el nova-el" ref={boxRef} tabIndex={0} onKeyDown={onKey}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onPointerLeave={() => { if (!drag.current) { mouse.current = null; setHover(null); drawOverlay(); } }}
          onDoubleClick={onDoubleClick}>
          <canvas ref={baseRef} />
          <canvas ref={overRef} className="nova-overlay" />
        </div>
        <span className="tz-tag" title="Times in New York; trading day 17:00 → 17:00 NY">{nyZoneTag()}</span>
      </div>

      <div className="chart-foot">
        <div className="tool-pill">
          <button title="Magnet: the crosshair snaps to open / high / low / close" className={view.magnet ? "gold" : ""}
            onClick={() => setView({ ...view, magnet: !view.magnet })}><ToolIcon tool="magnet" size={17} /></button>
        </div>
        <span className="muted small nova-note">Nova engine (beta) · drawing tools arrive in phase 2 — switch to Classic to draw</span>
        <div className="grow" />
        {bottomRight}
      </div>
    </div>
  );
}
