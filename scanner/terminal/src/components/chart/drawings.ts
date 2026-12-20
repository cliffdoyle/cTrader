import type {
  IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesAttachedParameter, SeriesType, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type { Bar, Highlight } from "../../types";
import { dispTime, fmtPrice, nyFull } from "../../lib/time";
import { PALETTE, type Palette } from "../../lib/theme";

/** Classic tools + the Nova (phase 2) tools; Classic skips the kinds it cannot draw. */
export type Kind =
  | "trend" | "ray" | "hline" | "hray" | "vline" | "rect" | "fib" | "long" | "short" | "text" | "measure"
  | "extended" | "arrow" | "ellipse" | "channel" | "fibext" | "callout" | "path" | "brush" | "prange" | "drange";
export type Tool = "cursor" | Kind;
export type Pt = { t: number; p: number };
/** Saved per user and symbol (`/api/v2/drawings/{sym}`); the style fields are optional so older drawings stay valid.
 * Rendered by the Nova engine in `scanner/chart/src/drawings.rs` (dash 0 solid · 1 dashed · 2 dotted; fill = opacity
 * 0–1; ext = extend 1 left · 2 right). */
export type Drawing = {
  id: string; kind: Kind; pts: Pt[]; color: string; text?: string;
  width?: number; dash?: 0 | 1 | 2; fill?: number; ext?: number; size?: number; levels?: number[];
  hidden?: boolean; locked?: boolean;
  /** Fib retracement / extension settings (TradingView's Style tab); absent = the classic one-colour look. */
  fib?: FibStyle;
  /** Timeframes the drawing shows on (TradingView's Visibility tab); absent = all. */
  tfs?: string[];
};
export type FibLevel = { v: number; on: boolean; color: string };
export type FibStyle = {
  levels: FibLevel[];
  /** Every level in the drawing's colour. */
  one: boolean;
  trend: { on: boolean; color?: string; width: number; dash: 0 | 1 | 2 };
  width: number; dash: 0 | 1 | 2;
  reverse: boolean;
  bg: boolean; bgAlpha: number;
  labelH: "left" | "center" | "right"; labelV: "top" | "middle" | "bottom";
  prices: boolean; values: boolean; percent: boolean; size: number;
  /** Nova extras for the retracement: volume profile and the 0.618–0.79 OTE band. */
  profile: boolean; ote: boolean;
};

const CLICKS: Record<Kind, number> = {
  trend: 2, ray: 2, hline: 1, hray: 1, vline: 1, rect: 2, fib: 2, long: 2, short: 2, text: 1, measure: 2,
  extended: 2, arrow: 2, ellipse: 2, channel: 3, fibext: 3, callout: 2, path: 2, brush: 2, prange: 2, drange: 2,
};
export const FIB_LEVELS = [0, 0.25, 0.5, 0.618, 0.705, 0.75, 0.79, 1];
export const COLORS = ["#b08d57", "#4a7fb0", "#2f9e6e", "#d0584d", "#8c6bc2", "#d9913a", "#7d8794"];
const GREEN = "rgba(47, 158, 110, ";
const RED = "rgba(208, 88, 77, ";
const HANDLE_R = 5;
const HIT = 6;

type Meta = { digits: number; pip: number; unit: string };
type Hit = { id: string; handle: number } | null;
type Drag = { id: string; handle: number; startL: number; startP: number; orig: Pt[] };

const uid = () => Math.random().toString(36).slice(2, 10);

function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function rayEnd(x1: number, y1: number, x2: number, y2: number, w: number, h: number): [number, number] {
  const dx = x2 - x1, dy = y2 - y1;
  if (!dx && !dy) return [x2, y2];
  const ts = [dx > 0 ? (w - x1) / dx : dx < 0 ? -x1 / dx : Infinity, dy > 0 ? (h - y1) / dy : dy < 0 ? -y1 / dy : Infinity];
  const t = Math.max(1, Math.min(...ts));
  return [x1 + dx * t, y1 + dy * t];
}

function pill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, fg = "#fff", align: "left" | "right" | "center" = "left") {
  ctx.font = "600 11px Inter Variable, Inter, system-ui, sans-serif";
  const w = ctx.measureText(text).width + 12;
  const x0 = align === "left" ? x : align === "right" ? x - w : x - w / 2;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(x0, y - 10, w, 20, 5);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x0 + 6, y + 0.5);
  return w;
}

export class DrawingLayer implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: () => void = () => {};
  private bars: Bar[] = [];
  private tfSec = 3600;
  private meta: Meta = { digits: 5, pip: 0.0001, unit: "pips" };
  items: Drawing[] = [];
  private draft: Drawing | null = null;
  selected: string | null = null;
  private hover: string | null = null;
  private highlight: Highlight | null = null;
  tool: Tool = "cursor";
  magnet = true;
  color = COLORS[0];
  private drag: Drag | null = null;
  private pal: Palette = PALETTE.light;
  private past: string[] = [];
  private future: string[] = [];
  private snap = "[]";
  private breaks = false;
  private view: IPrimitivePaneView;
  private cleanup: (() => void)[] = [];

  constructor(
    private el: HTMLElement,
    private cb: {
      onChange: (items: Drawing[]) => void; onSelect: (d: Drawing | null) => void; onTool: (t: Tool) => void;
      onHistory?: (canUndo: boolean, canRedo: boolean) => void;
    },
  ) {
    const renderer: IPrimitivePaneRenderer = { draw: (target: CanvasRenderingTarget2D) => this.draw(target) };
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }

  // --- primitive API ---
  attached(p: SeriesAttachedParameter<Time>) {
    this.chart = p.chart as IChartApi;
    this.series = p.series;
    this.requestUpdate = p.requestUpdate;
    this.listen();
  }
  detached() {
    this.cleanup.forEach((f) => f());
    this.cleanup = [];
    this.chart = null;
    this.series = null;
  }
  paneViews() {
    return [this.view];
  }
  updateAllViews() {}

  // --- state ---
  setBars(bars: Bar[], tfSec: number) {
    this.bars = bars;
    this.tfSec = tfSec;
    this.requestUpdate();
  }
  setTheme(p: Palette) {
    this.pal = p;
    this.requestUpdate();
  }
  setSessionBreaks(on: boolean) {
    this.breaks = on;
    this.requestUpdate();
  }
  setMeta(m: Meta) {
    this.meta = m;
    this.requestUpdate();
  }
  setItems(items: Drawing[]) {
    this.items = items;
    this.draft = null;
    this.past = [];
    this.future = [];
    this.snap = JSON.stringify(items);
    this.cb.onHistory?.(false, false);
    if (this.selected && !items.some((d) => d.id === this.selected)) this.select(null);
    this.requestUpdate();
  }
  setTool(t: Tool) {
    this.tool = t;
    this.draft = null;
    this.el.style.cursor = t === "cursor" ? "" : "crosshair";
    this.requestUpdate();
  }
  setHighlight(h: Highlight | null) {
    this.highlight = h;
    this.requestUpdate();
  }
  setColor(c: string) {
    this.color = c;
    const d = this.items.find((x) => x.id === this.selected);
    if (d) {
      d.color = c;
      this.changed();
    }
  }
  updateItem(id: string, f: (d: Drawing) => void) {
    const d = this.items.find((x) => x.id === id);
    if (d) {
      f(d);
      this.changed();
    }
  }
  deleteSelected() {
    if (!this.selected) return;
    this.items = this.items.filter((d) => d.id !== this.selected);
    this.select(null);
    this.changed();
  }
  clear() {
    this.items = [];
    this.select(null);
    this.changed();
  }
  private select(id: string | null) {
    this.selected = id;
    this.cb.onSelect(this.items.find((d) => d.id === id) || null);
    this.requestUpdate();
  }
  undo() {
    if (!this.past.length) return;
    this.future.push(this.snap);
    this.restore(this.past.pop()!);
  }
  redo() {
    if (!this.future.length) return;
    this.past.push(this.snap);
    this.restore(this.future.pop()!);
  }
  private restore(s: string) {
    this.snap = s;
    this.items = JSON.parse(s);
    this.select(null);
    this.cb.onChange(this.items);
    this.cb.onHistory?.(this.past.length > 0, this.future.length > 0);
    this.requestUpdate();
  }
  private changed() {
    const s = JSON.stringify(this.items);
    if (s !== this.snap) {
      this.past.push(this.snap);
      if (this.past.length > 100) this.past.shift();
      this.future = [];
      this.snap = s;
      this.cb.onHistory?.(true, false);
    }
    this.items = [...this.items];
    this.cb.onChange(this.items);
    if (this.selected) this.cb.onSelect(this.items.find((d) => d.id === this.selected) || null);
    this.requestUpdate();
  }

  // --- coordinates (logical index space handles weekends and times beyond the last candle) ---
  private tToL(t: number): number {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (t <= b[0].time) return (t - b[0].time) / this.tfSec;
    if (t >= b[n - 1].time) return n - 1 + (t - b[n - 1].time) / this.tfSec;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (b[mid].time <= t) lo = mid;
      else hi = mid;
    }
    return lo + (t - b[lo].time) / (b[hi].time - b[lo].time);
  }
  private lToT(l: number): number {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (l <= 0) return b[0].time + l * this.tfSec;
    if (l >= n - 1) return b[n - 1].time + (l - (n - 1)) * this.tfSec;
    const i = Math.floor(l);
    return b[i].time + (l - i) * (b[i + 1].time - b[i].time);
  }
  private scale() {
    const ts = this.chart!.timeScale();
    const x0 = ts.logicalToCoordinate(0 as Logical) ?? 0;
    const x1 = ts.logicalToCoordinate(1 as Logical) ?? x0 + 6;
    return { x0, sp: x1 - x0 || 6 };
  }
  private lToX(l: number) {
    const { x0, sp } = this.scale();
    return x0 + l * sp;
  }
  private xToL(x: number) {
    const { x0, sp } = this.scale();
    return (x - x0) / sp;
  }
  private tToX(t: number) {
    return this.lToX(this.tToL(t));
  }
  private pToY(p: number) {
    return (this.series?.priceToCoordinate(p) ?? -9999) as number;
  }
  private yToP(y: number) {
    return (this.series?.coordinateToPrice(y) ?? 0) as number;
  }
  private pointAt(x: number, y: number): Pt {
    const l = Math.round(this.xToL(x));
    let p = this.yToP(y);
    const bar = this.bars[l];
    if (this.magnet && bar) {
      let best = p, bestD = 14;
      for (const v of [bar.open, bar.high, bar.low, bar.close]) {
        const d = Math.abs(this.pToY(v) - y);
        if (d < bestD) {
          bestD = d;
          best = v;
        }
      }
      p = best;
    }
    return { t: this.lToT(l), p: +p.toFixed(this.meta.digits) };
  }
  private paneSize() {
    const s = this.chart!.paneSize(0);
    return { w: s.width, h: s.height };
  }

  // --- rendering ---
  private draw(target: CanvasRenderingTarget2D) {
    if (!this.chart || !this.series || !this.bars.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const { width: w, height: h } = mediaSize;
      if (this.breaks) this.drawBreaks(ctx, w, h);
      if (this.highlight) this.drawHighlight(ctx, this.highlight, w);
      for (const d of this.items) if (!d.hidden) this.drawOne(ctx, d, w, h, d.id === this.selected, d.id === this.hover);
      if (this.draft) this.drawOne(ctx, this.draft, w, h, true, false);
    });
  }

  /** Dotted vertical line where a new trading day starts (17:00 New York), like TradingView's session breaks. */
  private drawBreaks(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const ts = this.chart!.timeScale();
    const vr = ts.getVisibleLogicalRange();
    if (!vr) return;
    const from = Math.max(1, Math.floor(vr.from)), to = Math.min(this.bars.length - 1, Math.ceil(vr.to));
    ctx.save();
    ctx.strokeStyle = this.pal.swing;
    ctx.globalAlpha = 0.45;
    ctx.setLineDash([2, 4]);
    ctx.lineWidth = 1;
    let prev = Math.floor(dispTime(this.bars[from - 1].time) / 86400);
    for (let i = from; i <= to; i++) {
      const day = Math.floor(dispTime(this.bars[i].time) / 86400);
      if (day !== prev) {
        const x = Math.round(this.lToX(i - 0.5)) + 0.5;
        if (x > 0 && x < w) {
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
          ctx.stroke();
        }
      }
      prev = day;
    }
    ctx.restore();
  }

  private drawHighlight(ctx: CanvasRenderingContext2D, hl: Highlight, w: number) {
    ctx.save();
    const label = (text: string | undefined, y: number, bg: string) => text && pill(ctx, text, 8, y, bg);
    if (hl.type === "zone" || hl.type === "range") {
      const y1 = this.pToY(hl.high), y2 = this.pToY(hl.low);
      const bull = hl.type === "zone" && hl.dir === "bullish";
      const base = hl.type === "range" ? "rgba(74, 127, 176, " : bull ? GREEN : hl.type === "zone" && hl.dir === "bearish" ? RED : "rgba(176, 125, 46, ";
      ctx.fillStyle = base + "0.14)";
      ctx.fillRect(0, Math.min(y1, y2), w, Math.abs(y2 - y1));
      ctx.strokeStyle = base + "0.9)";
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      for (const y of [y1, y2]) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      label(hl.label, Math.min(y1, y2) - 12, base + "0.95)");
    } else if (hl.type === "level") {
      const y = this.pToY(hl.price);
      ctx.strokeStyle = this.pal.level;
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      label(`${hl.label ?? ""} ${fmtPrice(hl.price, this.meta.digits)}`.trim(), y - 13, this.pal.level);
    } else if (hl.type === "position") {
      const n = this.bars.length;
      const d: Drawing = {
        id: "_hl", kind: hl.dir === "bearish" ? "short" : "long", color: this.pal.accent,
        pts: [{ t: this.bars[Math.max(0, n - 30)].time, p: hl.entry }, { t: this.lToT(n + 15), p: hl.stop },
          { t: this.lToT(n + 15), p: hl.target ?? hl.entry + 2 * (hl.entry - hl.stop) }],
      };
      this.drawOne(ctx, d, w, 0, false, false);
    }
    ctx.restore();
  }

  private drawOne(ctx: CanvasRenderingContext2D, d: Drawing, w: number, h: number, sel: boolean, hov: boolean) {
    const pts = d.pts.map((p) => ({ x: this.tToX(p.t), y: this.pToY(p.p) }));
    const dg = this.meta.digits;
    ctx.save();
    ctx.strokeStyle = d.color;
    ctx.fillStyle = d.color;
    ctx.lineWidth = sel || hov ? 2 : 1.5;
    ctx.lineCap = "round";
    const line = (x1: number, y1: number, x2: number, y2: number) => {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    };
    switch (d.kind) {
      case "trend":
        line(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
        break;
      case "ray": {
        const [ex, ey] = rayEnd(pts[0].x, pts[0].y, pts[1].x, pts[1].y, w, h || 4000);
        line(pts[0].x, pts[0].y, ex, ey);
        break;
      }
      case "hline":
        line(0, pts[0].y, w, pts[0].y);
        pill(ctx, fmtPrice(d.pts[0].p, dg), w - 4, pts[0].y, d.color, "#fff", "right");
        break;
      case "hray":
        line(pts[0].x, pts[0].y, w, pts[0].y);
        pill(ctx, fmtPrice(d.pts[0].p, dg), w - 4, pts[0].y, d.color, "#fff", "right");
        break;
      case "vline":
        line(pts[0].x, 0, pts[0].x, h || 4000);
        break;
      case "rect": {
        const x = Math.min(pts[0].x, pts[1].x), y = Math.min(pts[0].y, pts[1].y);
        ctx.globalAlpha = 0.14;
        ctx.fillRect(x, y, Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y));
        ctx.globalAlpha = 1;
        ctx.strokeRect(x, y, Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y));
        break;
      }
      case "fib":
        this.drawFib(ctx, d, pts);
        break;
      case "long":
      case "short":
        this.drawPosition(ctx, d);
        break;
      case "text":
        pill(ctx, d.text || "Text", pts[0].x, pts[0].y, this.pal.labelBg, d.color);
        break;
      case "measure":
        this.drawMeasure(ctx, d, pts);
        break;
    }
    if (sel) this.drawHandles(ctx, d);
    ctx.restore();
  }

  /** Volume-by-price inside the Fib's time range, drawn from its right edge; the busiest row (POC) in gold. */
  private drawProfile(ctx: CanvasRenderingContext2D, d: Drawing, xl: number, xr: number) {
    const [a, b] = d.pts;
    const lo = Math.min(a.p, b.p), hi = Math.max(a.p, b.p);
    if (!(hi > lo) || xr - xl < 30) return;
    const i0 = Math.max(0, Math.ceil(this.tToL(Math.min(a.t, b.t))));
    const i1 = Math.min(this.bars.length - 1, Math.floor(this.tToL(Math.max(a.t, b.t))));
    if (i1 <= i0) return;
    const N = 40, step = (hi - lo) / N, bins = new Array<number>(N).fill(0);
    for (let i = i0; i <= i1; i++) {
      const k = this.bars[i];
      const l = Math.max(lo, k.low), h = Math.min(hi, k.high);
      if (h < l) continue;
      const b0 = Math.min(N - 1, Math.floor((l - lo) / step)), b1 = Math.min(N - 1, Math.floor((h - lo) / step));
      const share = (k.volume || 1) / (b1 - b0 + 1);  // no tick volume → time-at-price
      for (let j = b0; j <= b1; j++) bins[j] += share;
    }
    const max = Math.max(...bins);
    if (!max) return;
    const poc = bins.indexOf(max);
    const maxW = Math.min(160, (xr - xl) * 0.42);
    ctx.save();
    for (let j = 0; j < N; j++) {
      const y1 = this.pToY(lo + j * step), y2 = this.pToY(lo + (j + 1) * step);
      const w = (bins[j] / max) * maxW;
      ctx.fillStyle = j === poc ? this.pal.level : this.pal.profile;
      ctx.fillRect(xr - w, Math.min(y1, y2) + 0.6, w, Math.max(1, Math.abs(y1 - y2) - 1.2));
    }
    pill(ctx, "POC", xr - maxW - 6, this.pToY(lo + (poc + 0.5) * step), this.pal.level, "#fff", "right");
    ctx.restore();
  }

  private drawFib(ctx: CanvasRenderingContext2D, d: Drawing, pts: { x: number; y: number }[]) {
    const [a, b] = d.pts;
    const xl = Math.min(pts[0].x, pts[1].x), xr = Math.max(pts[0].x, pts[1].x);
    const lvl = (v: number) => b.p + (a.p - b.p) * v;
    this.drawProfile(ctx, d, xl, xr);
    // OTE band (0.618–0.79) — where the 0.705/0.75 entries sit
    const y618 = this.pToY(lvl(0.618)), y79 = this.pToY(lvl(0.79));
    ctx.globalAlpha = 0.12;
    ctx.fillRect(xl, Math.min(y618, y79), xr - xl, Math.abs(y79 - y618));
    ctx.globalAlpha = 1;
    ctx.setLineDash([4, 4]);
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.font = "500 10.5px Inter Variable, Inter, system-ui, sans-serif";
    ctx.textBaseline = "bottom";
    for (const v of FIB_LEVELS) {
      const y = this.pToY(lvl(v));
      ctx.lineWidth = v === 0.75 ? 1.6 : 1;
      ctx.globalAlpha = v === 0 || v === 1 || v === 0.75 ? 1 : 0.7;
      ctx.beginPath();
      ctx.moveTo(xl, y);
      ctx.lineTo(xr, y);
      ctx.stroke();
      ctx.fillText(`${v} (${fmtPrice(lvl(v), this.meta.digits)})`, xl + 3, y - 2);
    }
    ctx.globalAlpha = 1;
  }

  /** Two clicks (entry, stop) → [entry, stop, target] with a 2R target and a box at least 20 bars wide. */
  private expandPosition(d: Drawing): Pt[] {
    if (d.pts.length >= 3) return d.pts;
    const e = d.pts[0];
    let r = Math.abs(d.pts[1].p - e.p);
    if (!r) r = Math.abs(e.p) * 0.002;
    const sign = d.kind === "long" ? 1 : -1;
    const right = this.lToT(Math.max(this.tToL(d.pts[1].t), this.tToL(e.t) + 20));
    return [e, { t: right, p: +(e.p - sign * r).toFixed(this.meta.digits) }, { t: right, p: +(e.p + sign * 2 * r).toFixed(this.meta.digits) }];
  }

  private posGeom(d: Drawing) {
    const [e, s, t] = this.expandPosition(d);
    return { x0: this.tToX(e.t), x1: this.tToX(s.t), yE: this.pToY(e.p), yS: this.pToY(s.p), yT: this.pToY(t.p) };
  }

  private drawPosition(ctx: CanvasRenderingContext2D, d: Drawing) {
    const [e, s, t] = this.expandPosition(d);
    const { x0, x1, yE, yS, yT } = this.posGeom(d);
    const xl = Math.min(x0, x1), wd = Math.abs(x1 - x0);
    ctx.fillStyle = GREEN + "0.18)";
    ctx.fillRect(xl, Math.min(yE, yT), wd, Math.abs(yT - yE));
    ctx.fillStyle = RED + "0.18)";
    ctx.fillRect(xl, Math.min(yE, yS), wd, Math.abs(yS - yE));
    ctx.strokeStyle = this.pal.labelText;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xl, yE);
    ctx.lineTo(xl + wd, yE);
    ctx.stroke();
    const { pip, unit, digits } = this.meta;
    const risk = Math.abs(e.p - s.p), reward = Math.abs(t.p - e.p);
    const dist = (v: number) => (unit === "pips" ? (v / pip).toFixed(1) : v.toFixed(digits > 2 ? 2 : digits));
    const cx = xl + wd / 2;
    const tTop = yT < yE;
    pill(ctx, `Target ${fmtPrice(t.p, digits)} · ${dist(reward)} ${unit} · ${risk ? (reward / risk).toFixed(2) : "—"}R`, cx,
      tTop ? Math.min(yT, yE) - 13 : Math.max(yT, yE) + 13, GREEN + "0.95)", "#fff", "center");
    pill(ctx, `Stop ${fmtPrice(s.p, digits)} · ${dist(risk)} ${unit}`, cx, tTop ? Math.max(yS, yE) + 13 : Math.min(yS, yE) - 13,
      RED + "0.95)", "#fff", "center");
    pill(ctx, `${d.kind === "long" ? "Long" : "Short"} ${fmtPrice(e.p, digits)}`, xl + 4, yE, this.pal.labelBg, this.pal.labelText);
  }

  private drawMeasure(ctx: CanvasRenderingContext2D, d: Drawing, pts: { x: number; y: number }[]) {
    const [a, b] = d.pts;
    const up = b.p >= a.p;
    const base = up ? "rgba(74, 127, 176, " : RED;
    const x = Math.min(pts[0].x, pts[1].x), y = Math.min(pts[0].y, pts[1].y);
    ctx.fillStyle = base + "0.16)";
    ctx.fillRect(x, y, Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y));
    const diff = b.p - a.p;
    const bars = Math.round(this.tToL(b.t) - this.tToL(a.t));
    const { pip, unit, digits } = this.meta;
    const txt = `${diff >= 0 ? "+" : ""}${fmtPrice(diff, digits)} (${((diff / a.p) * 100).toFixed(2)}%) · ` +
      `${unit === "pips" ? (diff / pip).toFixed(1) + " pips · " : ""}${bars} bars`;
    pill(ctx, txt, (pts[0].x + pts[1].x) / 2, up ? y - 14 : y + Math.abs(pts[1].y - pts[0].y) + 14, base + "0.95)", "#fff", "center");
  }

  private handles(d: Drawing): { x: number; y: number }[] {
    if (d.kind === "long" || d.kind === "short") {
      const g = this.posGeom(d);
      return [{ x: g.x0, y: g.yE }, { x: g.x0, y: g.yS }, { x: g.x0, y: g.yT }, { x: g.x1, y: g.yE }];
    }
    if (d.kind === "hline") return [{ x: this.paneSize().w / 2, y: this.pToY(d.pts[0].p) }];
    if (d.kind === "vline") return [{ x: this.tToX(d.pts[0].t), y: this.paneSize().h / 2 }];
    return d.pts.map((p) => ({ x: this.tToX(p.t), y: this.pToY(p.p) }));
  }

  private drawHandles(ctx: CanvasRenderingContext2D, d: Drawing) {
    ctx.setLineDash([]);
    for (const p of this.handles(d)) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, HANDLE_R, 0, Math.PI * 2);
      ctx.fillStyle = this.pal.handle;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = d.kind === "long" || d.kind === "short" ? this.pal.labelText : d.color;
      ctx.stroke();
    }
  }

  // --- hit testing ---
  private hitAt(x: number, y: number): Hit {
    const sel = this.items.find((d) => d.id === this.selected);
    if (sel) {
      const i = this.handles(sel).findIndex((p) => Math.hypot(p.x - x, p.y - y) <= HANDLE_R + 3);
      if (i >= 0) return { id: sel.id, handle: i };
    }
    const { w, h } = this.paneSize();
    for (let k = this.items.length - 1; k >= 0; k--) {
      const d = this.items[k];
      if (d.hidden) continue;
      const pts = d.pts.map((p) => ({ x: this.tToX(p.t), y: this.pToY(p.p) }));
      let on = false;
      switch (d.kind) {
        case "trend":
          on = distToSeg(x, y, pts[0].x, pts[0].y, pts[1].x, pts[1].y) < HIT;
          break;
        case "ray": {
          const [ex, ey] = rayEnd(pts[0].x, pts[0].y, pts[1].x, pts[1].y, w, h);
          on = distToSeg(x, y, pts[0].x, pts[0].y, ex, ey) < HIT;
          break;
        }
        case "hline":
          on = Math.abs(y - pts[0].y) < HIT;
          break;
        case "hray":
          on = Math.abs(y - pts[0].y) < HIT && x >= pts[0].x - HIT;
          break;
        case "vline":
          on = Math.abs(x - pts[0].x) < HIT;
          break;
        case "rect":
        case "measure":
        case "fib": {
          const xl = Math.min(pts[0].x, pts[1].x), xr = Math.max(pts[0].x, pts[1].x);
          let yt = Math.min(pts[0].y, pts[1].y), yb = Math.max(pts[0].y, pts[1].y);
          if (d.kind === "fib") {
            const ys = FIB_LEVELS.map((v) => this.pToY(d.pts[1].p + (d.pts[0].p - d.pts[1].p) * v));
            yt = Math.min(...ys);
            yb = Math.max(...ys);
          }
          on = x >= xl - HIT && x <= xr + HIT && y >= yt - HIT && y <= yb + HIT;
          break;
        }
        case "long":
        case "short": {
          const g = this.posGeom(d);
          on = x >= Math.min(g.x0, g.x1) && x <= Math.max(g.x0, g.x1) && y >= Math.min(g.yS, g.yT) && y <= Math.max(g.yS, g.yT);
          break;
        }
        case "text":
          on = x >= pts[0].x && x <= pts[0].x + 8 * (d.text || "Text").length + 12 && Math.abs(y - pts[0].y) < 11;
          break;
      }
      if (on) return { id: d.id, handle: -1 };
    }
    return null;
  }

  // --- interaction ---
  private local(ev: MouseEvent | Touch) {
    const r = this.el.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  private inPane(x: number, y: number) {
    const { w, h } = this.paneSize();
    return x >= 0 && y >= 0 && x <= w && y <= h;
  }

  private down(x: number, y: number): boolean {
    if (!this.chart || !this.inPane(x, y) || !this.bars.length) return false;
    if (this.tool !== "cursor") {
      const pt = this.pointAt(x, y);
      const kind = this.tool;
      if (!this.draft) {
        if (CLICKS[kind] === 1) {
          const d: Drawing = { id: uid(), kind, pts: [pt], color: this.color };
          if (kind === "text") {
            const text = window.prompt("Text", "Note");
            if (!text) return true;
            d.text = text;
          }
          this.finish(d);
        } else {
          this.draft = { id: uid(), kind, pts: [pt, { ...pt }], color: this.color };
        }
      } else {
        this.draft.pts[1] = pt;
        this.finish(this.draft);
      }
      this.requestUpdate();
      return true;
    }
    const hit = this.hitAt(x, y);
    if (!hit) {
      if (this.selected) this.select(null);
      return false;
    }
    if (hit.id !== this.selected) this.select(hit.id);
    const d = this.items.find((v) => v.id === hit.id)!;
    this.drag = { id: d.id, handle: hit.handle, startL: this.xToL(x), startP: this.yToP(y), orig: d.pts.map((p) => ({ ...p })) };
    return true;
  }

  private finish(d: Drawing) {
    if (d.kind === "long" || d.kind === "short") d.pts = this.expandPosition(d);
    this.draft = null;
    this.items = [...this.items, d];
    this.setTool("cursor");
    this.cb.onTool("cursor");
    this.select(d.id);
    this.changed();
  }

  private move(x: number, y: number) {
    if (!this.chart) return;
    if (this.draft) {
      this.draft.pts[1] = this.pointAt(x, y);
      this.requestUpdate();
      return;
    }
    if (this.drag) {
      const d = this.items.find((v) => v.id === this.drag!.id);
      if (!d) return;
      const g = this.drag;
      if (g.handle < 0) {
        const dl = Math.round(this.xToL(x) - g.startL);
        const dp = this.yToP(y) - g.startP;
        d.pts = g.orig.map((p) => ({ t: this.lToT(this.tToL(p.t) + dl), p: +(p.p + dp).toFixed(this.meta.digits) }));
      } else {
        const pt = this.pointAt(x, y);
        if (d.kind === "long" || d.kind === "short") {
          if (g.handle === 0) d.pts[0] = pt;
          else if (g.handle === 3) d.pts[1].t = d.pts[2].t = pt.t;
          else d.pts[g.handle].p = pt.p;
        } else if (d.kind === "hline") d.pts[0].p = pt.p;
        else if (d.kind === "vline") d.pts[0].t = pt.t;
        else d.pts[g.handle] = pt;
      }
      this.requestUpdate();
      return;
    }
    if (this.tool === "cursor") {
      const hit = this.inPane(x, y) ? this.hitAt(x, y) : null;
      const id = hit?.id ?? null;
      this.el.style.cursor = hit ? (hit.handle >= 0 ? "grab" : "pointer") : "";
      if (id !== this.hover) {
        this.hover = id;
        this.requestUpdate();
      }
    }
  }

  private up() {
    if (this.drag) {
      this.drag = null;
      this.changed();
    }
  }

  private listen() {
    const opt = { capture: true } as const;
    const md = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const { x, y } = this.local(e);
      if (this.down(x, y)) {
        e.stopPropagation();
        e.preventDefault();
      }
    };
    const mm = (e: MouseEvent) => {
      const { x, y } = this.local(e);
      this.move(x, y);
    };
    const mu = () => this.up();
    const ts = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const { x, y } = this.local(e.touches[0]);
      if (this.down(x, y)) {
        e.stopPropagation();
        e.preventDefault();
      }
    };
    const tm = (e: TouchEvent) => {
      if (!this.drag && !this.draft) return;
      const { x, y } = this.local(e.touches[0]);
      this.move(x, y);
      e.stopPropagation();
      e.preventDefault();
    };
    const dbl = (e: MouseEvent) => {
      const { x, y } = this.local(e);
      const hit = this.hitAt(x, y);
      const d = hit && this.items.find((v) => v.id === hit.id);
      if (d && d.kind === "text") {
        const text = window.prompt("Text", d.text || "");
        if (text) this.updateItem(d.id, (v) => (v.text = text));
        e.stopPropagation();
      }
    };
    const key = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement)?.isContentEditable) return;
      if ((e.key === "Delete" || e.key === "Backspace") && this.selected) {
        this.deleteSelected();
        e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        if (e.shiftKey) this.redo();
        else this.undo();
        e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        this.redo();
        e.preventDefault();
      } else if (e.key === "Escape") {
        this.draft = null;
        this.setTool("cursor");
        this.cb.onTool("cursor");
        this.select(null);
      }
    };
    this.el.addEventListener("mousedown", md, opt);
    this.el.addEventListener("touchstart", ts, { capture: true, passive: false });
    this.el.addEventListener("touchmove", tm, { capture: true, passive: false });
    this.el.addEventListener("dblclick", dbl, opt);
    window.addEventListener("mousemove", mm);
    window.addEventListener("mouseup", mu);
    window.addEventListener("touchend", mu);
    window.addEventListener("keydown", key);
    this.cleanup.push(
      () => this.el.removeEventListener("mousedown", md, opt),
      () => this.el.removeEventListener("touchstart", ts, opt),
      () => this.el.removeEventListener("touchmove", tm, opt),
      () => this.el.removeEventListener("dblclick", dbl, opt),
      () => window.removeEventListener("mousemove", mm),
      () => window.removeEventListener("mouseup", mu),
      () => window.removeEventListener("touchend", mu),
      () => window.removeEventListener("keydown", key),
    );
  }
}

export const describe = (d: Drawing, digits: number) =>
  d.kind === "long" || d.kind === "short"
    ? `${d.kind} ${fmtPrice(d.pts[0].p, digits)} · stop ${fmtPrice(d.pts[1].p, digits)} · target ${fmtPrice(d.pts[2].p, digits)} (${nyFull(d.pts[0].t)} NY)`
    : `${d.kind} ${d.pts.map((p) => fmtPrice(p.p, digits)).join(" → ")}`;
