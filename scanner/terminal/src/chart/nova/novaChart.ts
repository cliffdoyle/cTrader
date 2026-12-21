// Browser side of the Rust chart (scanner/chart, built with `npm run wasm`): loads the WebAssembly module, passes
// bars, settings and layers in, and copies each rendered frame (RGBA, device pixels) into a canvas. The same renderer
// makes the server PNGs.
import wasmUrl from "./nova_chart.wasm?url";
import type { Bar } from "../../types";

type Exports = {
  memory: WebAssembly.Memory;
  nc_alloc(n: number): number;
  nc_dealloc(p: number, n: number): void;
  nc_new(w: number, h: number, dpr: number): number;
  nc_drop(c: number): void;
  nc_resize(c: number, w: number, h: number, dpr: number): void;
  nc_set_bars(c: number, p: number, n: number, tf: number): void;
  nc_set_symbol(c: number, p: number, len: number, digits: number): void;
  nc_set_dark(c: number, dark: number): void;
  nc_set_colors(c: number, up: number, upWick: number, down: number, downWick: number): void;
  nc_pan(c: number, dx: number): void;
  nc_zoom(c: number, factor: number, x: number): void;
  nc_render(c: number): number;
  nc_px_width(c: number): number;
  nc_px_height(c: number): number;
  nc_info(c: number, x: number, y: number, magnet: number): number;
  nc_info_ptr(c: number): number;
  nc_set_style(c: number, style: number): void;
  nc_set_scale(c: number, mode: number, inverted: number): void;
  nc_set_flags(c: number, sessions: number, legend: number, showLast: number): void;
  nc_set_tz(c: number, p: number, n: number): void;
  nc_set_now(c: number, now: number): void;
  nc_set_hover(c: number, i: number): void;
  nc_stretch_price(c: number, dy: number): void;
  nc_pan_price(c: number, dy: number): void;
  nc_drag_price(c: number, dy: number): void;
  nc_zoom_box(c: number, x0: number, y0: number, x1: number, y1: number): number;
  nc_view_get(c: number, out: number): void;
  nc_view_set(c: number, spacing: number, offset: number, lo: number, hi: number, auto: number): void;
  nc_reset_scale(c: number): void;
  nc_reset_view(c: number): void;
  nc_auto_scale(c: number): number;
  nc_scroll_to(c: number, t: number): void;
  nc_first_visible(c: number): number;
  nc_update_last(c: number, t: number, o: number, h: number, l: number, cl: number, v: number): void;
  nc_set_pane_height(c: number, k: number, h: number): void;
  nc_set_layers(c: number, p: number, len: number): number;
  nc_set_drawings(c: number, p: number, len: number): number;
  nc_hit(c: number, x: number, y: number, tol: number): number;
  nc_hit_handle(): number;
  nc_logical_at(c: number, x: number): number;
  nc_x_of_logical(c: number, l: number): number;
  nc_time_of_logical(c: number, l: number): number;
  nc_logical_of_time(c: number, t: number): number;
  nc_price_at(c: number, y: number): number;
  nc_y_of_price(c: number, p: number): number;
  nc_magnet(c: number, l: number, y: number): number;
  nc_set_ict(c: number, p: number, len: number): number;
  nc_set_htf(c: number, tf: number, p: number, n: number): void;
  nc_set_sessions(c: number, p: number, len: number): number;
};

/** Session boxes (port of the TradingView indicator's Sessions group) — see `scanner/chart/src/sessions.rs`.
 * Windows in the order Asia, London, New York AM, New York PM; times "HH:MM" New York. */
export type SessionsSettings = {
  on: boolean; wins: { on: boolean; start: string; end: string }[]; days: number; histDays: number; shade: boolean;
};

/** ICT overlay switches — see `scanner/chart/src/ict.rs`. */
export type IctSettings = {
  fvg?: boolean; fvgHtf?: number[]; ifvg?: boolean; filled?: boolean; fvgMax?: number; fvgMinAtr?: number;
  swings?: boolean; swingN?: number; structure?: boolean;
  pd?: boolean; pw?: boolean; eq?: boolean; opens?: boolean;
};

/** Chart styles, in the renderer's numbering. */
export const STYLES = ["Candles", "Hollow candles", "Bars", "Line", "Area", "Baseline", "Heikin Ashi"] as const;
export type ScaleMode = 0 | 1 | 2; // normal · log · percent

export type ChartInfo = {
  i: number; t: number; x: number; y: number; pane: number; plot_w: number; plot_h: number; total_h: number;
  pane_tops: number[]; price: string; time: string;
  bar: [number, number, number, number, number]; prev_c: number; lines: (number | null)[]; panes: (number | null)[][];
  o: string; h: string; l: string; c: string; up: boolean;
};

/** What is drawn over the bars — see `scanner/chart/src/spec.rs`. */
export type Overlay =
  | { kind: "band"; t0: number; t1: number; fill: string; label?: string }
  | { kind: "rect"; t0: number; t1: number; p0: number; p1: number; fill: string; stroke?: string; label?: string; fit?: boolean }
  | { kind: "hline"; p: number; t0?: number; t1?: number; color: string; dash?: boolean; width?: number; label?: string; tag?: boolean; fit?: boolean }
  | { kind: "line"; t0: number; p0: number; t1: number; p1: number; color: string; width?: number; dash?: boolean }
  | { kind: "marker"; t: number; p: number; text: string; color: string; below?: boolean };
export type LineSpec = { values: (number | null)[]; color: string; width?: number };
export type PaneSpec = { kind: "volume"; height: number } | { kind: "lines"; height: number; lines: LineSpec[]; levels?: number[] };
export type Layers = { overlays?: Overlay[]; lines?: LineSpec[]; panes?: PaneSpec[] };

let loading: Promise<Exports> | null = null;
const load = () =>
  (loading ||= (async () => {
    const buf = await (await fetch(wasmUrl)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(buf, {});
    return instance.exports as unknown as Exports;
  })());

export class NovaChart {
  private ctx: CanvasRenderingContext2D;
  private x: Exports;
  private c: number;
  readonly canvas: HTMLCanvasElement;

  private constructor(x: Exports, c: number, canvas: HTMLCanvasElement) {
    this.x = x;
    this.c = c;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false })!;
  }

  static async create(canvas: HTMLCanvasElement, w: number, h: number, dpr: number) {
    const x = await load();
    const chart = new NovaChart(x, x.nc_new(w, h, dpr), canvas);
    chart.fitCanvas(w, h);
    return chart;
  }

  private fitCanvas(w: number, h: number) {
    this.canvas.width = this.x.nc_px_width(this.c);
    this.canvas.height = this.x.nc_px_height(this.c);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
  }

  /** Copies a string into WebAssembly memory for one call. */
  private withStr<T>(s: string, f: (p: number, len: number) => T): T {
    const b = new TextEncoder().encode(s), bytes = Math.max(1, b.length);
    const p = this.x.nc_alloc(bytes);
    new Uint8Array(this.x.memory.buffer, p, b.length).set(b);
    try {
      return f(p, b.length);
    } finally {
      this.x.nc_dealloc(p, bytes);
    }
  }

  resize(w: number, h: number, dpr: number) {
    this.x.nc_resize(this.c, w, h, dpr);
    this.fitCanvas(w, h);
  }

  setBars(bars: Bar[], tfSecs: number) {
    const n = bars.length, bytes = Math.max(8, n * 48);
    const p = this.x.nc_alloc(bytes);
    const f = new Float64Array(this.x.memory.buffer, p, n * 6);
    bars.forEach((b, i) => f.set([b.time, b.open, b.high, b.low, b.close, b.volume || 0], i * 6));
    this.x.nc_set_bars(this.c, p, n, tfSecs);
    this.x.nc_dealloc(p, bytes);
  }

  /** A live tick: updates the forming bar or starts a new one. */
  updateLast(b: Bar) {
    this.x.nc_update_last(this.c, b.time, b.open, b.high, b.low, b.close, b.volume || 0);
  }

  /** ICT overlays to compute and draw (FVG / IFVG, structure, liquidity, sessions). */
  setIct(s: IctSettings): boolean {
    return this.withStr(JSON.stringify(s), (p, len) => this.x.nc_set_ict(this.c, p, len) === 1);
  }

  /** Session boxes. */
  setSessions(s: SessionsSettings): boolean {
    return this.withStr(JSON.stringify(s), (p, len) => this.x.nc_set_sessions(this.c, p, len) === 1);
  }

  /** Higher-timeframe bars for the ICT overlays (an empty list removes that timeframe). */
  setHtf(tfSecs: number, bars: Bar[]) {
    const n = bars.length, bytes = Math.max(8, n * 48);
    const p = this.x.nc_alloc(bytes);
    const f = new Float64Array(this.x.memory.buffer, p, n * 6);
    bars.forEach((b, i) => f.set([b.time, b.open, b.high, b.low, b.close, b.volume || 0], i * 6));
    this.x.nc_set_htf(this.c, tfSecs, p, n);
    this.x.nc_dealloc(p, bytes);
  }

  setSymbol(symbol: string, digits: number) {
    this.withStr(symbol, (p, len) => this.x.nc_set_symbol(this.c, p, len, digits));
  }

  /** Replaces overlays, main-chart lines and panes; false if the JSON was rejected. */
  setLayers(layers: Layers): boolean {
    return this.withStr(JSON.stringify(layers), (p, len) => this.x.nc_set_layers(this.c, p, len) === 1);
  }

  /** Drawings (z-order, last on top) + selected ids + hovered id — see `scanner/chart/src/drawings.rs`. */
  setDrawings(json: string): boolean {
    return this.withStr(json, (p, len) => this.x.nc_set_drawings(this.c, p, len) === 1);
  }
  /** Index (in the last `setDrawings` list) and handle (−1 = body) of the drawing under CSS (x, y). */
  hit(x: number, y: number, tol = 6): { i: number; handle: number } | null {
    const i = this.x.nc_hit(this.c, x, y, tol);
    return i < 0 ? null : { i, handle: this.x.nc_hit_handle() };
  }
  /** Fractional bar index under CSS x, and back. */
  logicalAt(x: number) {
    return this.x.nc_logical_at(this.c, x);
  }
  xOfLogical(l: number) {
    return this.x.nc_x_of_logical(this.c, l);
  }
  /** Bar index ↔ unix time (interpolated between bars, extrapolated with the timeframe beyond them). */
  timeOfLogical(l: number) {
    return this.x.nc_time_of_logical(this.c, l);
  }
  logicalOfTime(t: number) {
    return this.x.nc_logical_of_time(this.c, t);
  }
  priceAt(y: number) {
    return this.x.nc_price_at(this.c, y);
  }
  yOfPrice(p: number) {
    return this.x.nc_y_of_price(this.c, p);
  }
  /** Open/high/low/close of bar round(l) nearest to y, or null outside the bars. */
  magnet(l: number, y: number): number | null {
    const v = this.x.nc_magnet(this.c, l, y);
    return Number.isNaN(v) ? null : v;
  }

  setDark(dark: boolean) {
    this.x.nc_set_dark(this.c, dark ? 1 : 0);
  }
  /** Candle colours "#rrggbb" (body and wick); empty = the theme's own. */
  setColors(up: string, down: string) {
    const h = (s: string) => (/^#[0-9a-f]{6}$/i.test(s) ? ((parseInt(s.slice(1), 16) << 8) | 0xff) >>> 0 : 0);
    const [u, d] = up && down ? [h(up), h(down)] : [0, 0];
    this.x.nc_set_colors(this.c, u, u, d, d);
  }
  setStyle(style: number) {
    this.x.nc_set_style(this.c, style);
  }
  setScale(mode: ScaleMode, inverted: boolean) {
    this.x.nc_set_scale(this.c, mode, inverted ? 1 : 0);
  }
  setFlags(sessions: boolean, legend: boolean, showLast = true) {
    this.x.nc_set_flags(this.c, sessions ? 1 : 0, legend ? 1 : 0, showLast ? 1 : 0);
  }
  /** Display time zone as (from unix time, UTC offset s) steps; [] = New York (the trading-day clock). */
  setTz(steps: [number, number][]) {
    const n = steps.length, bytes = Math.max(8, n * 16);
    const p = this.x.nc_alloc(bytes);
    new Float64Array(this.x.memory.buffer, p, n * 2).set(steps.flat());
    this.x.nc_set_tz(this.c, p, n);
    this.x.nc_dealloc(p, bytes);
  }
  /** Unix time now: the forming candle's countdown under the price tag (0 hides it). */
  setNow(t: number) {
    this.x.nc_set_now(this.c, t);
  }
  setHover(i: number | null) {
    this.x.nc_set_hover(this.c, i ?? -1);
  }
  pan(dx: number) {
    this.x.nc_pan(this.c, dx);
  }
  zoom(factor: number, x: number) {
    this.x.nc_zoom(this.c, factor, x);
  }
  stretchPrice(dy: number) {
    this.x.nc_stretch_price(this.c, dy);
  }
  panPrice(dy: number) {
    this.x.nc_pan_price(this.c, dy);
  }
  /** Free vertical drag (cTrader): switches auto-scale off and moves the price range. */
  dragPrice(dy: number) {
    this.x.nc_drag_price(this.c, dy);
  }
  /** Zoom into a CSS box of the main chart (TradingView's zoom-in tool); false if the box is too small. */
  zoomBox(x0: number, y0: number, x1: number, y1: number): boolean {
    return this.x.nc_zoom_box(this.c, x0, y0, x1, y1) === 1;
  }
  /** The view (spacing, right offset, price range, auto-scale) — for stepping back with "zoom out". */
  viewState(): number[] {
    const p = this.x.nc_alloc(40);
    this.x.nc_view_get(this.c, p);
    const v = Array.from(new Float64Array(this.x.memory.buffer, p, 5));
    this.x.nc_dealloc(p, 40);
    return v;
  }
  setViewState(v: number[]) {
    this.x.nc_view_set(this.c, v[0], v[1], v[2], v[3], v[4]);
  }
  resetScale() {
    this.x.nc_reset_scale(this.c);
  }
  resetView() {
    this.x.nc_reset_view(this.c);
  }
  get autoScale(): boolean {
    return this.x.nc_auto_scale(this.c) === 1;
  }
  scrollTo(t: number) {
    this.x.nc_scroll_to(this.c, t);
  }
  /** Fractional index of the bar at the left edge. */
  firstVisible(): number {
    return this.x.nc_first_visible(this.c);
  }
  setPaneHeight(k: number, h: number) {
    this.x.nc_set_pane_height(this.c, k, h);
  }

  /** Renders and blits a frame; returns the time spent in Rust and in the blit (ms). */
  render(): { rust: number; blit: number } {
    const t0 = performance.now();
    const p = this.x.nc_render(this.c);
    const t1 = performance.now();
    const w = this.x.nc_px_width(this.c), h = this.x.nc_px_height(this.c);
    this.ctx.putImageData(new ImageData(new Uint8ClampedArray(this.x.memory.buffer, p, w * h * 4), w, h), 0, 0);
    return { rust: t1 - t0, blit: performance.now() - t1 };
  }

  info(x: number, y: number, magnet = false): ChartInfo | null {
    const len = this.x.nc_info(this.c, x, y, magnet ? 1 : 0);
    const s = new TextDecoder().decode(new Uint8Array(this.x.memory.buffer, this.x.nc_info_ptr(this.c), len));
    return s.length > 2 ? (JSON.parse(s) as ChartInfo) : null;
  }

  dispose() {
    this.x.nc_drop(this.c);
  }
}
