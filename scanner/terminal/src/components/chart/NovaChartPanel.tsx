import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarSearch, Camera, ClipboardCopy, Layers as LayersIcon, Loader2, Maximize2, Minimize2, Sparkles, ZoomIn, ZoomOut } from "lucide-react";
import { api } from "../../api";
import type { Bar, Highlight, PriceAlert, Quote, SymbolInfo, TF } from "../../types";
import { TF_SEC, ZONES, fmtPrice, nyLocalToUnix, zoneSteps, zoneTag } from "../../lib/time";
import { liveBar, reconcile } from "../../lib/liveBars";
import { useLiveQuote } from "../../lib/useQuotes";
import { ema } from "../../lib/indicators";
import { PALETTE, useTheme, type Palette } from "../../lib/theme";
import { NovaChart, STYLES, type ChartInfo, type IctSettings, type Layers, type Overlay, type ScaleMode, type SessionsSettings } from "../../chart/nova/novaChart";
import type { Drawing } from "./drawings";
import { DrawController, type NovaTool } from "./novaDrawings";
import { ContextMenu, DrawToolbar, ObjectTree, SelectionBar, toolHint, type Ctx } from "./NovaDrawUI";
import { DrawingSettings } from "./DrawingSettings";
import { OrderTicket } from "./OrderTicket";

const TFS: TF[] = ["m1", "m5", "m15", "m30", "h1", "h4", "d1", "w1"];
const TF_SHORT: Record<TF, string> = { m1: "1m", m5: "5m", m15: "15m", m30: "30m", h1: "1h", h4: "4h", d1: "1d", w1: "1w" };
const EMA_COLORS: Record<number, string> = { 20: "#c9a23f", 50: "#4a7fb0", 200: "#8c6bc2" };
type Ind = {
  vol: boolean; swings: boolean; sessions: boolean; ema20: boolean; ema50: boolean; ema200: boolean; pdhl: boolean;
  fvg: boolean; fvgH1: boolean; fvgH4: boolean; fvgD1: boolean; ifvg: boolean; fvgFilled: boolean; bos: boolean;
  pw: boolean; eq: boolean; opens: boolean;
};
const IND_DEFAULT: Ind = {
  vol: true, swings: true, sessions: true, ema20: false, ema50: false, ema200: false, pdhl: true,
  fvg: false, fvgH1: false, fvgH4: false, fvgD1: false, ifvg: false, fvgFilled: false, bos: false,
  pw: false, eq: false, opens: false,
};
const IND_LABEL: Record<keyof Ind, string> = {
  vol: "Volume pane", swings: "Swing points", sessions: "Session breaks (17:00 NY)", ema20: "EMA 20", ema50: "EMA 50", ema200: "EMA 200",
  pdhl: "Previous day high / low", fvg: "FVG (chart timeframe)", fvgH1: "1H FVG", fvgH4: "4H FVG", fvgD1: "Daily FVG",
  ifvg: "Inverse FVG (IFVG)", fvgFilled: "Show filled FVGs", bos: "BOS / CHoCH", pw: "Previous week high / low",
  eq: "Equal highs / lows", opens: "Day, midnight & week opens",
};
/** Indicators menu sections; the ICT ones are computed in Rust by the code the backtest engine uses (`scanner/ict`). */
const IND_GROUPS: [string, (keyof Ind)[]][] = [
  ["Chart", ["vol", "sessions", "ema20", "ema50", "ema200"]],
  ["ICT · imbalances", ["fvg", "fvgH1", "fvgH4", "fvgD1", "ifvg", "fvgFilled"]],
  ["ICT · structure", ["swings", "bos"]],
  ["ICT · liquidity", ["pdhl", "pw", "eq", "opens"]],
];
const ictFrom = (ind: Ind): IctSettings => ({
  fvg: ind.fvg, fvgHtf: [ind.fvgH1 && 3600, ind.fvgH4 && 14400, ind.fvgD1 && 86400].filter((x): x is number => !!x),
  ifvg: ind.ifvg, filled: ind.fvgFilled, swings: ind.swings, structure: ind.bos, pd: ind.pdhl, pw: ind.pw,
  eq: ind.eq, opens: ind.opens,
});
/** Session boxes — the TradingView indicator's Sessions group (ICT kill zones, New York time). */
const SESS_NAMES = ["Asia", "London", "New York AM", "New York PM"];
const SESS_DEFAULT: SessionsSettings = {
  on: true, days: 1, histDays: 0, shade: true,
  wins: [{ on: true, start: "20:00", end: "00:00" }, { on: true, start: "02:00", end: "05:00" }, { on: true, start: "07:30", end: "11:30" }, { on: true, start: "13:30", end: "16:00" }],
};
const SESS_HISTORY: [string, number][] = [["Off", 0], ["1 month", 31], ["3 months", 92], ["6 months", 183], ["1 year", 366]];
const PAGE = 1500;

type View = { style: number; mode: ScaleMode; inverted: boolean; magnet: boolean; volH: number; colors?: { preset: string; up: string; down: string } };
const VIEW_DEFAULT: View = { style: 0, mode: 0, inverted: false, magnet: false, volH: 96 };
/** Candle colour presets (up, down); "nova" = the theme's gold / ink. */
const CANDLE_PRESETS: [string, string, string, string][] = [
  ["nova", "Nova (gold / ink)", "", ""], ["tv", "TradingView (teal / red)", "#26a69a", "#ef5350"],
  ["ctrader", "cTrader (green / red)", "#1f9d55", "#e53935"], ["bright", "Bright green / red", "#00c853", "#ff1744"],
  ["blue", "Blue / red", "#2962ff", "#f23645"], ["mono", "Grey / black", "#b0b0b0", "#1c1c1c"],
];
function loadJson<T>(key: string, dflt: T): T {
  try {
    return { ...dflt, ...JSON.parse(localStorage.getItem(key) || "{}") };
  } catch {
    return dflt;
  }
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
      const s = h.t0 ?? t0;
      const out: Overlay[] = [{ kind: "rect", t0: s, t1, p0: h.entry, p1: h.stop, fill: "#d1434326" }];
      if (h.target) out.push({ kind: "rect", t0: s, t1, p0: h.entry, p1: h.target, fill: "#1f9d5526" });
      out.push({ kind: "hline", p: h.entry, t0: h.t0, color: p.labelText, tag: true, label: "Entry" });
      if (h.levels) {
        out.push({ kind: "hline", p: h.stop, t0: h.t0, color: "#d14343", tag: true, label: "SL" });
        if (h.target) out.push({ kind: "hline", p: h.target, t0: h.t0, color: "#1f9d55", tag: true, label: "TP" });
        if (h.t0) out.push({ kind: "marker", t: h.t0, p: h.entry, text: "Entry", color: p.labelText, below: h.dir === "long" });
      }
      return out;
    }
  }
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
  onAlertAt?: (price: number) => void;
  /** Admin with trading: long/short drawings get a Trade button (order ticket). */
  canTrade?: boolean;
};

/** Terminal chart on the Nova engine (Rust → WebAssembly): styles, scales, panes, interaction, live data (phase 1)
 * and drawing tools (phase 2 — rendered and hit-tested in Rust, interaction in `novaDrawings.ts`). */
export function NovaChartPanel({ sym, tf, setTf, quote: polled, highlight, onSelection, onDrawings, left, headExtra, overlay, bottomRight, aiOpen, onAI, alerts, onAlertAt, canTrade }: Props) {
  const quote = useLiveQuote(sym.symbol, polled);
  const [ticket, setTicket] = useState<Drawing | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overRef = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<NovaChart | null>(null);
  const barsRef = useRef<Bar[]>([]);
  const barsKey = useRef("");
  const lastLines = useRef<(number | null)[]>([]);
  const olderRef = useRef({ done: false });
  const olderP = useRef<Promise<boolean> | null>(null);
  const frame = useRef(0);
  const layersDirty = useRef(true);
  const mouse = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<{ kind: "plot" | "price" | "time" | "split" | "draw" | "zoom"; x: number; y: number; pane?: number; h?: number;
    vy?: number; free?: boolean; x0?: number; y0?: number } | null>(null);
  // TradingView's zoom-in tool: drag a box to magnify it; "zoom out" steps back through the views it replaced
  const [zoomTool, setZoomTool] = useState(false);
  const zoomToolRef = useRef(false);
  zoomToolRef.current = zoomTool;
  const zoomHist = useRef<number[][]>([]);
  const [canZoomOut, setCanZoomOut] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<ChartInfo | null>(null);
  const [ind, setInd] = useState<Ind>(() => loadJson("nova.ind", IND_DEFAULT));
  const [sess, setSess] = useState<SessionsSettings>(() => loadJson("nova.sess", SESS_DEFAULT));
  const setWin = (k: number, p: Partial<SessionsSettings["wins"][number]>) => setSess({ ...sess, wins: sess.wins.map((w, j) => (j === k ? { ...w, ...p } : w)) });
  const [view, setView] = useState<View>(() => loadJson("nova.view", VIEW_DEFAULT));
  const [menu, setMenu] = useState<"ind" | "style" | "goto" | "tz" | null>(null);
  const [tz, setTz] = useState(() => localStorage.getItem("nova.tz") || "exchange");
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

  // ---- drawings (phase 2): the controller owns them; saved per user and symbol like the classic chart ----
  const [tool, setTool] = useState<NovaTool>("cursor");
  const [sel, setSel] = useState<Drawing[]>([]);
  const [items, setItems] = useState<Drawing[]>([]);
  const [hist, setHist] = useState({ undo: false, redo: false });
  const [editId, setEditId] = useState<string | null>(null);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [tree, setTree] = useState(false);
  const [hideAll, setHideAll] = useState(false);
  const [stay, setStay] = useState(() => localStorage.getItem("nova.stay") === "1");
  const scheduleRef = useRef<() => void>(() => {});
  const cbRef = useRef({ onDrawings, onSelection, flash });
  cbRef.current = { onDrawings, onSelection, flash };
  const uiRef = useRef({ modal: false });
  uiRef.current.modal = !!editId || !!ctx;
  const saveRef = useRef<{ sym: string; timer: number | null; items: Drawing[] | null }>({ sym: sym.symbol, timer: null, items: null });
  const flushSave = useCallback(() => {
    const s = saveRef.current;
    if (s.timer) window.clearTimeout(s.timer);
    s.timer = null;
    if (!s.items) return;
    const items = s.items;
    s.items = null;
    api.put(`/drawings/${s.sym}`, { items }).catch((e) => cbRef.current.flash(`Drawings not saved: ${e.message || e}`));
  }, []);
  const ctlRef = useRef<DrawController | null>(null);
  if (!ctlRef.current) {
    ctlRef.current = new DrawController(() => chartRef.current, {
      changed: (list) => {
        const s = saveRef.current;
        s.items = list;
        if (s.timer) window.clearTimeout(s.timer);
        s.timer = window.setTimeout(flushSave, 600);
        setItems(list);
        cbRef.current.onDrawings(list);
      },
      selection: (s) => {
        setSel(s);
        cbRef.current.onSelection(s.length === 1 ? s[0] : null);
      },
      tool: setTool,
      history: (undo, redo) => setHist({ undo, redo }),
      redraw: () => scheduleRef.current(),
      edit: setEditId,
    });
  }
  const ctl = ctlRef.current;
  /** The settings panel opens on the side away from the drawing it edits. */
  const dlgLeft = useMemo(() => {
    const ch = chartRef.current, d = editId ? ctl.byId(editId) : null;
    if (!ch || !d?.pts.length) return false;
    const xs = d.pts.map((p) => ch.xOfLogical(ch.logicalOfTime(p.t)));
    return (Math.min(...xs) + Math.max(...xs)) / 2 > (boxRef.current?.clientWidth ?? 0) / 2;
  }, [editId, ctl]);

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
    const zd = drag.current;
    if (zd?.kind === "zoom") {
      // the box being dragged by the zoom-in tool
      const [x, y, w, h] = [Math.min(zd.x0!, zd.x), Math.min(zd.y0!, zd.y), Math.abs(zd.x - zd.x0!), Math.abs(zd.y - zd.y0!)];
      ctx.fillStyle = "rgba(41, 98, 255, 0.10)";
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = "rgba(41, 98, 255, 0.85)";
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(h));
      ctx.setLineDash([]);
      return;
    }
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
  scheduleRef.current = schedule;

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

  // bars for symbol / timeframe
  useEffect(() => {
    const ch = chartRef.current;
    if (!ready || !ch) return;
    let cancelled = false;
    olderRef.current = { done: false };
    zoomHist.current = [];
    setCanZoomOut(false);
    setLoading(true);
    setError(null);
    api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/${tf}?n=${PAGE}`)
      .then((r) => {
        if (cancelled) return;
        barsRef.current = r.bars;
        barsKey.current = `${sym.symbol}|${tf}`;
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

  // the market's saved drawings (a timeframe switch keeps them and their undo history)
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    flushSave();
    saveRef.current.sym = sym.symbol;
    ctl.setMeta({ digits: sym.digits, pip: sym.pip, unit: sym.unit });
    ctl.load([]);
    setItems([]);
    setEditId(null);
    setCtx(null);
    api.get<{ items: Drawing[] }>(`/drawings/${sym.symbol}`).then((r) => {
      if (cancelled) return;
      ctl.load(r.items || []);
      setItems(ctl.items);
      cbRef.current.onDrawings(ctl.items);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ready, sym.symbol, sym.digits, sym.pip, sym.unit, ctl, flushSave]);
  useEffect(() => () => flushSave(), [flushSave]);
  useEffect(() => {
    ctl.hideAll = hideAll;
    ctl.sync();
  }, [hideAll, ctl]);
  useEffect(() => ctl.setTf(tf), [tf, ctl]);
  useEffect(() => {
    ctl.stay = stay;
    localStorage.setItem("nova.stay", stay ? "1" : "0");
  }, [stay, ctl]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (uiRef.current.modal) {
        if (e.key === "Escape") setCtx(null);
        return;
      }
      // copy / paste / select-all belong to the page unless the chart has focus and no text is selected
      const clip = (e.ctrlKey || e.metaKey) && ["c", "v", "a"].includes(e.key.toLowerCase());
      if (clip && (document.activeElement !== boxRef.current || !(window.getSelection()?.isCollapsed ?? true))) return;
      if (ctl.key(e)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ctl]);

  // higher-timeframe bars for the ICT overlays (1H / 4H / D FVGs, previous day / week, opens), refreshed every minute
  useEffect(() => {
    const ch = chartRef.current;
    if (!ready || !ch) return;
    let off = false;
    const want: [TF, number, number][] = [];
    if (ind.fvgH1) want.push(["h1", 3600, 1500]);
    if (ind.fvgH4) want.push(["h4", 14400, 800]);
    if (ind.fvgD1 || ind.pdhl || ind.pw || ind.opens) want.push(["d1", 86400, 300]);
    if (ind.pw || ind.opens) want.push(["w1", 604800, 60]);
    for (const s of [3600, 14400, 86400, 604800]) ch.setHtf(s, []);
    const load = () =>
      Promise.all(want.map(([t, secs, n]) => api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/${t}?n=${n}`)
        .then((r) => !off && ch.setHtf(secs, r.bars)).catch(() => {})))
        .then(() => !off && schedule());
    load();
    const timer = want.length ? window.setInterval(load, 60_000) : 0;
    schedule();
    return () => {
      off = true;
      window.clearInterval(timer);
    };
  }, [ready, sym.symbol, ind.fvgH1, ind.fvgH4, ind.fvgD1, ind.pdhl, ind.pw, ind.opens, schedule]);

  // settings
  useEffect(() => {
    localStorage.setItem("nova.ind", JSON.stringify(ind));
    localStorage.setItem("nova.view", JSON.stringify(view));
    const ch = chartRef.current;
    if (!ch) return;
    ch.setStyle(view.style);
    ch.setScale(view.mode, view.inverted);
    ch.setColors(view.colors?.up || "", view.colors?.down || "");
    ch.setFlags(ind.sessions, false);
    ch.setIct(ictFrom(ind));
    ctl.magnet = view.magnet;
    relayer();
  }, [ind, view, ready, relayer, ctl]);
  useEffect(() => {
    localStorage.setItem("nova.sess", JSON.stringify(sess));
    chartRef.current?.setSessions(sess);
    relayer();
  }, [sess, ready, relayer]);
  useEffect(() => {
    chartRef.current?.setDark(theme === "dark");
    relayer();
  }, [theme, relayer]);
  useEffect(() => {
    localStorage.setItem("nova.tz", tz);
    let steps: [number, number][] = [];
    try {
      steps = tz === "exchange" ? [] : zoneSteps(tz);
    } catch {
      steps = []; // a zone this browser does not know: New York
    }
    chartRef.current?.setTz(steps);
    schedule();
  }, [tz, ready, schedule]);
  // the forming candle's countdown under the price tag (TradingView style)
  useEffect(() => {
    if (!ready) return;
    const tick = () => {
      chartRef.current?.setNow(Date.now() / 1000);
      schedule();
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [ready, schedule]);
  useEffect(relayer, [alerts, highlight, relayer]);

  // live forming candle from the quote stream
  useEffect(() => {
    const ch = chartRef.current, bars = barsRef.current;
    if (!ch || !quote || barsKey.current !== `${sym.symbol}|${tf}`) return;
    const bar = liveBar(bars[bars.length - 1], quote, tf);
    if (!bar) return;
    if (bar.time === bars[bars.length - 1].time) bars[bars.length - 1] = bar;
    else bars.push(bar);
    ch.updateLast(bar);
    relayer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote?.bid, quote?.t, tf, relayer]);

  // the broker's own newest candles every 20 s: closed candles become exact, the forming one keeps its wicks
  useEffect(() => {
    if (!ready) return;
    let off = false;
    const key = `${sym.symbol}|${tf}`;
    const sync = () => api.get<{ bars: Bar[]; synced: number | null }>(`/bars/${sym.symbol}/${tf}?n=3`).then((r) => {
      const ch = chartRef.current, bars = barsRef.current;
      if (off || !ch || barsKey.current !== key || !bars.length) return;
      const k = reconcile(bars, r.bars, r.synced, TF_SEC[tf]);
      if (k < 0) return;
      if (k >= bars.length - 1) ch.updateLast(bars[bars.length - 1]);
      else ch.setBars(bars, TF_SEC[tf]);
      relayer();
    }).catch(() => {});
    const timer = window.setInterval(sync, 20_000);
    return () => {
      off = true;
      window.clearInterval(timer);
    };
  }, [ready, sym.symbol, tf, relayer]);

  // ---- pointer interaction ----
  const pos = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const zoneAt = (x: number, y: number) => {
    const info = chartRef.current?.info(x, y);
    if (!info) return { kind: "plot" as const, main: true };
    const split = info.pane_tops.findIndex((t) => Math.abs(y - t) <= 4);
    if (split >= 0 && x < info.plot_w) return { kind: "split" as const, pane: split };
    if (y > info.total_h) return { kind: "time" as const };
    if (x > info.plot_w) return { kind: (y < info.plot_h ? "price" : "none") as "price" | "none" };
    return { kind: "plot" as const, main: y <= info.plot_h };
  };
  const cursorFor = (k: string) => ({ split: "row-resize", time: "ew-resize", price: "ns-resize", plot: "crosshair", none: "default" })[k] || "default";
  const mods = (e: React.PointerEvent | React.MouseEvent) =>
    ({ shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, touch: "pointerType" in e && e.pointerType === "touch" });

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return; // right button = context menu
    const p = pos(e);
    pointers.current.set(e.pointerId, p);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    boxRef.current?.focus();
    if (pointers.current.size === 2 && !ctl.busy) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = Math.hypot(a.x - b.x, a.y - b.y);
      drag.current = null;
      return;
    }
    const z = zoneAt(p.x, p.y);
    if (zoomToolRef.current && z.kind === "plot" && z.main) {
      drag.current = { kind: "zoom", x: p.x, y: p.y, x0: p.x, y0: p.y };
      return;
    }
    if (z.kind === "plot" && z.main && ctl.down(p.x, p.y, mods(e))) {
      drag.current = { kind: "draw", x: p.x, y: p.y };
      return;
    }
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
    if (d?.kind === "zoom") {
      d.x = p.x;
      d.y = p.y;
      return drawOverlay();
    }
    if (d?.kind === "draw" || (!d && ctl.draft)) {
      ctl.move(p.x, p.y, mods(e));
      return drawOverlay();
    }
    if (!d) {
      const z = zoneAt(p.x, p.y);
      let cur = cursorFor(z.kind);
      if (z.kind === "plot" && z.main) cur = zoomToolRef.current ? "zoom-in" : ctl.tool !== "cursor" ? "crosshair" : ctl.hoverAt(p.x, p.y) ?? cur;
      else ctl.clearHover();
      boxRef.current!.style.cursor = cur;
      return drawOverlay();
    }
    const dx = p.x - d.x, dy = p.y - d.y;
    if (d.kind === "plot") {
      ch.pan(dx);
      // cTrader: the chart moves up / down too — once the drag has clearly gone vertical, auto-scale switches off
      // (it comes back with the Auto button or a double-click on the price axis); small wobbles keep it on
      d.vy = (d.vy ?? 0) + dy;
      if (!d.free && !ch.autoScale) d.free = true;
      if (!d.free && Math.abs(d.vy) > 10) {
        d.free = true;
        ch.dragPrice(d.vy);
      } else if (d.free) ch.dragPrice(dy);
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
    if (d?.kind === "zoom" && e.type !== "pointercancel") {
      const ch = chartRef.current;
      const before = ch?.viewState();
      if (ch && before && ch.zoomBox(d.x0!, d.y0!, d.x, d.y)) {
        zoomHist.current.push(before);
        setCanZoomOut(true);
        setZoomTool(false); // one box per click, like TradingView
      }
      schedule();
    }
    if (d?.kind === "draw") {
      const p = pos(e);
      ctl.up(p.x, p.y);
    }
    if (d?.kind === "split" && d.h) setView((v) => ({ ...v, volH: Math.round(d.h!) }));
    if (boxRef.current) boxRef.current.style.cursor = "crosshair";
    drawOverlay();
  };
  const onDoubleClick = (e: React.MouseEvent) => {
    const p = pos(e);
    const z = zoneAt(p.x, p.y);
    const ch = chartRef.current;
    if (!ch) return;
    if (z.kind === "plot" && z.main && ctl.dblclick(p.x, p.y)) return;
    if (z.kind === "price") ch.resetScale();
    else if (z.kind === "time") ch.resetView();
    schedule();
  };
  /** Right-click: cancels a drawing in progress, otherwise the drawing / chart menu. */
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const ch = chartRef.current;
    if (!ch) return;
    if (ctl.draft || ctl.tool !== "cursor") return ctl.setTool("cursor");
    const p = pos(e);
    const z = zoneAt(p.x, p.y);
    if (z.kind !== "plot" || !z.main) return;
    const hit = ctl.selectAt(p.x, p.y);
    setCtx({ x: e.clientX, y: e.clientY, price: ch.priceAt(p.y), drawing: !!hit });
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

  const zoomOut = () => {
    const ch = chartRef.current;
    if (!ch) return;
    const v = zoomHist.current.pop();
    if (v) ch.setViewState(v);
    else ch.resetView();
    setCanZoomOut(zoomHist.current.length > 0);
    schedule();
  };
  const onKey = (e: React.KeyboardEvent) => {
    const ch = chartRef.current;
    if (!ch) return;
    const w = boxRef.current!.clientWidth - 72;
    if (e.key === "ArrowLeft") ch.pan(60);
    else if (e.key === "ArrowRight") ch.pan(-60);
    else if (e.key === "+" || e.key === "=" || e.key === "ArrowUp") ch.zoom(1.15, w);
    else if (e.key === "-" || e.key === "ArrowDown") ch.zoom(1 / 1.15, w);
    else if (e.key.toLowerCase() === "z" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.shiftKey) return zoomOut();
      setZoomTool((v) => !v);
    } else if (e.key === "Escape" && (zoomToolRef.current || drag.current?.kind === "zoom")) {
      if (drag.current?.kind === "zoom") drag.current = null;
      setZoomTool(false);
      drawOverlay();
    } else if (e.key === "Home" || (e.altKey && e.key.toLowerCase() === "r")) {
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
    ctl.sync(true); // drawings without selection handles
    ch.render();
    then(ch.canvas);
    ch.setFlags(state.current.ind.sessions, false);
    ctl.sync();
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
            <div className="menu right style-menu" onMouseLeave={() => setMenu(null)}>
              {STYLES.map((s, k) => (
                <button key={s} className={`menu-item ${view.style === k ? "on" : ""}`} onClick={() => { setView({ ...view, style: k }); setMenu(null); }}>{s}</button>
              ))}
              <div className="menu-sep" />
              <div className="menu-title">Candle colours</div>
              {CANDLE_PRESETS.map(([id, label, up, down]) => (
                <button key={id} className={`menu-item ${(view.colors?.preset || "nova") === id ? "on" : ""}`}
                  onClick={() => setView({ ...view, colors: id === "nova" ? undefined : { preset: id, up, down } })}>
                  <span className="swatches"><i style={{ background: up || pal.up }} /><i style={{ background: down || pal.down }} /></span>{label}
                </button>
              ))}
              <div className="sess-row colour-row">
                <span className="grow">Custom</span>
                <label title="Up candles">Up <input type="color" value={view.colors?.up || "#26a69a"}
                  onChange={(e) => setView({ ...view, colors: { preset: "custom", up: e.target.value, down: view.colors?.down || "#ef5350" } })} /></label>
                <label title="Down candles">Down <input type="color" value={view.colors?.down || "#ef5350"}
                  onChange={(e) => setView({ ...view, colors: { preset: "custom", up: view.colors?.up || "#26a69a", down: e.target.value } })} /></label>
              </div>
            </div>
          )}
        </div>
        <div className="tf-pill zoom-pill">
          <button className={zoomTool ? "on" : ""} title="Zoom in: drag a box over the area to magnify (Z)" onClick={() => setZoomTool((v) => !v)}><ZoomIn size={14} /></button>
          <button disabled={!canZoomOut} title="Zoom out: back to the previous view (Shift+Z)" onClick={zoomOut}><ZoomOut size={14} /></button>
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
            <div className="menu right ind-menu" onMouseLeave={() => setMenu(null)}>
              {IND_GROUPS.map(([title, keys]) => (
                <div key={title}>
                  <div className="menu-title">{title}</div>
                  {keys.map((k) => (
                    <label key={k} className="menu-item">
                      <input type="checkbox" checked={ind[k]} onChange={() => setInd({ ...ind, [k]: !ind[k] })} />
                      <span>{IND_LABEL[k]}</span>
                    </label>
                  ))}
                </div>
              ))}
              <div>
                <div className="menu-title">Sessions · ICT kill zones (New York time)</div>
                <label className="menu-item">
                  <input type="checkbox" checked={sess.on} onChange={() => setSess({ ...sess, on: !sess.on })} />
                  <span>Session boxes</span>
                </label>
                {sess.wins.map((w, k) => (
                  <div key={k} className={`sess-row ${sess.on ? "" : "off"}`}>
                    <label><input type="checkbox" checked={w.on} disabled={!sess.on} onChange={() => setWin(k, { on: !w.on })} /> {SESS_NAMES[k]}</label>
                    <input type="time" value={w.start} disabled={!sess.on} onChange={(e) => e.target.value && setWin(k, { start: e.target.value })} />
                    <span>–</span>
                    <input type="time" value={w.end} disabled={!sess.on} onChange={(e) => e.target.value && setWin(k, { end: e.target.value })} />
                  </div>
                ))}
                <div className={`sess-row ${sess.on ? "" : "off"}`} title="Trading days of session boxes with high / low labels (1-60). The latest day also gets open/close ticks and dotted high / low lines that stop where price swept them.">
                  <span className="grow">Days with labels</span>
                  <input type="number" min={1} max={60} value={sess.days} disabled={!sess.on}
                    onChange={(e) => setSess({ ...sess, days: Math.min(60, Math.max(1, Math.round(+e.target.value) || 1)) })} />
                </div>
                <div className={`sess-row ${sess.on ? "" : "off"}`} title="Older sessions as plain boxes (no labels), from the chart's loaded candles.">
                  <span className="grow">History (plain boxes)</span>
                  <select value={sess.histDays} disabled={!sess.on} onChange={(e) => setSess({ ...sess, histDays: +e.target.value })}>
                    {SESS_HISTORY.map(([l, d]) => <option key={d} value={d}>{l}</option>)}
                  </select>
                </div>
                <label className="menu-item">
                  <input type="checkbox" checked={sess.shade} disabled={!sess.on || !sess.histDays} onChange={() => setSess({ ...sess, shade: !sess.shade })} />
                  <span>Shade session times in the history</span>
                </label>
                <button className="menu-item muted small" onClick={() => setSess(SESS_DEFAULT)}>Reset session times</button>
              </div>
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
        {sel.length > 0 && !editId && <SelectionBar ctl={ctl} sel={sel} onEdit={setEditId} onAlert={onAlertAt} onTrade={canTrade ? setTicket : undefined} />}
        {ticket && <OrderTicket d={ticket} sym={sym} onClose={() => setTicket(null)} onDone={(m) => {
          setToast(m);
          window.setTimeout(() => setToast(null), 4000);
        }} />}
        {tree && !editId && <ObjectTree ctl={ctl} items={items} sel={sel} digits={sym.digits} onClose={() => setTree(false)} onEdit={setEditId} />}
        {editId && <DrawingSettings key={editId} ctl={ctl} id={editId} digits={sym.digits} left={dlgLeft} tf={tf} onClose={() => setEditId(null)} />}
        {zoomTool ? <div className="draw-hint">Drag a box over the area to zoom in · Esc to cancel</div>
          : toolHint(tool) && <div className="draw-hint">{toolHint(tool)}</div>}
        {error && <div className="chart-msg">{error}</div>}
        {toast && <div className="chart-toast">{toast}</div>}
        <div className="chart-el nova-el" ref={boxRef} tabIndex={0} onKeyDown={onKey}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onPointerLeave={() => { if (!drag.current) { mouse.current = null; setHover(null); ctl.clearHover(); drawOverlay(); } }}
          onDoubleClick={onDoubleClick} onContextMenu={onContextMenu}>
          <canvas ref={baseRef} />
          <canvas ref={overRef} className="nova-overlay" />
        </div>
        {ctx && (
          <ContextMenu ctx={ctx} ctl={ctl} sel={sel} digits={sym.digits} hideAll={hideAll} onClose={() => setCtx(null)} onEdit={setEditId}
            onAlert={onAlertAt} onTree={() => setTree(true)} onHideAll={() => setHideAll((v) => !v)}
            onResetView={() => { chartRef.current?.resetView(); schedule(); }} onAutoScale={() => { chartRef.current?.resetScale(); schedule(); }} />
        )}
        <div className="dropdown tz-pick">
          <button className="tz-tag" title="Chart time zone (the trading day stays 17:00 → 17:00 New York)"
            onClick={() => setMenu(menu === "tz" ? null : "tz")}>{zoneTag(tz)}</button>
          {menu === "tz" && (
            <div className="menu tz-menu" onMouseLeave={() => setMenu(null)}>
              <div className="menu-title">Time zone</div>
              {ZONES.map(([z, label]) => (
                <button key={z} className={`menu-item ${tz === z ? "on" : ""}`} onClick={() => { setTz(z); setMenu(null); }}>
                  <span className="grow">{label}</span><span className="muted small">{zoneTag(z)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="chart-foot">
        <DrawToolbar ctl={ctl} tool={tool} magnet={view.magnet} onMagnet={() => setView({ ...view, magnet: !view.magnet })} stay={stay}
          onStay={() => setStay((v) => !v)} hist={editId ? { undo: false, redo: false } : hist} hideAll={hideAll} onHideAll={() => setHideAll((v) => !v)} tree={tree}
          onTree={() => setTree((v) => !v)} count={items.length} />
        <div className="grow" />
        {bottomRight}
      </div>
    </div>
  );
}
