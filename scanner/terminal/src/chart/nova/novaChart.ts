// Browser side of the Rust chart (scanner/chart, built with `npm run wasm`): loads the WebAssembly module, passes
// bars in, and copies each rendered frame (RGBA, device pixels) into a canvas. The same renderer makes the server PNGs.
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
  nc_pan(c: number, dx: number): void;
  nc_zoom(c: number, factor: number, x: number): void;
  nc_render(c: number): number;
  nc_px_width(c: number): number;
  nc_px_height(c: number): number;
  nc_info(c: number, x: number, y: number): number;
  nc_info_ptr(c: number): number;
};

export type ChartInfo = {
  i: number; x: number; plot_w: number; plot_h: number; price: string; time: string;
  o: string; h: string; l: string; c: string; up: boolean;
};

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
  private canvas: HTMLCanvasElement;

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

  setSymbol(symbol: string, digits: number) {
    const s = new TextEncoder().encode(symbol), bytes = Math.max(1, s.length);
    const p = this.x.nc_alloc(bytes);
    new Uint8Array(this.x.memory.buffer, p, s.length).set(s);
    this.x.nc_set_symbol(this.c, p, s.length, digits);
    this.x.nc_dealloc(p, bytes);
  }

  setDark(dark: boolean) {
    this.x.nc_set_dark(this.c, dark ? 1 : 0);
  }
  pan(dx: number) {
    this.x.nc_pan(this.c, dx);
  }
  zoom(factor: number, x: number) {
    this.x.nc_zoom(this.c, factor, x);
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

  info(x: number, y: number): ChartInfo | null {
    const len = this.x.nc_info(this.c, x, y);
    const s = new TextDecoder().decode(new Uint8Array(this.x.memory.buffer, this.x.nc_info_ptr(this.c), len));
    return s.length > 2 ? (JSON.parse(s) as ChartInfo) : null;
  }

  dispose() {
    this.x.nc_drop(this.c);
  }
}
