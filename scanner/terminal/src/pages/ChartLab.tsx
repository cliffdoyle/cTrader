import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Bar, SymbolInfo } from "../types";
import { TF_SEC } from "../lib/time";

type TF = keyof typeof TF_SEC;
import { useTheme } from "../lib/theme";
import { NovaChart, type ChartInfo } from "../chart/nova/novaChart";
import { Page } from "./Soon";

const TFS: TF[] = ["m1", "m5", "m15", "h1", "h4", "d1"];

/** Phase 0 of the Nova chart: the Rust/WebAssembly renderer on live data, with frame timings. */
export function ChartLab({ symbols }: { symbols: SymbolInfo[] }) {
  const [sym, setSym] = useState("NAS100");
  const [tf, setTf] = useState<TF>("m5");
  const [theme] = useTheme();
  const [stats, setStats] = useState({ rust: 0, blit: 0, fps: 0, bars: 0 });
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null);
  const chart = useRef<NovaChart | null>(null);
  const frame = useRef(0);
  const times = useRef<number[]>([]);
  const mouse = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<number | null>(null);

  const drawOverlay = () => {
    const c = over.current, ch = chart.current;
    if (!c || !ch) return;
    const ctx = c.getContext("2d")!;
    // clear in raw canvas pixels: with browser zoom < 100 % the ratio is < 1 and a scaled clear would miss the edges
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(c.width / Math.max(1, c.clientWidth), 0, 0, c.height / Math.max(1, c.clientHeight), 0, 0);
    const m = mouse.current;
    if (!m || drag.current !== null) return;
    const info: ChartInfo | null = ch.info(m.x, m.y);
    if (!info || m.x > info.plot_w || m.y > info.plot_h) return;
    const dark = document.documentElement.dataset.theme === "dark";
    ctx.strokeStyle = dark ? "rgba(240,239,233,.45)" : "rgba(20,20,15,.45)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(info.x) + 0.5, 0); ctx.lineTo(Math.round(info.x) + 0.5, info.plot_h);
    ctx.moveTo(0, Math.round(m.y) + 0.5); ctx.lineTo(info.plot_w, Math.round(m.y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = "600 11.5px 'Inter Variable', Inter, sans-serif";
    ctx.textBaseline = "middle";
    const label = (text: string, x: number, y: number, w: number, center: boolean) => {
      ctx.fillStyle = dark ? "#f0efe9" : "#141414";
      ctx.fillRect(x, y - 10, w, 20);
      ctx.fillStyle = dark ? "#121211" : "#ffffff";
      ctx.fillText(text, center ? x + (w - ctx.measureText(text).width) / 2 : x + 8, y);
    };
    label(info.price, info.plot_w + 1, m.y, 71, false);
    const tw = ctx.measureText(info.time).width + 20;
    label(info.time, Math.min(Math.max(info.x - tw / 2, 0), info.plot_w - tw), info.plot_h + 14, tw, true);
    setHover(info);
  };
  const [hover, setHover] = useState<ChartInfo | null>(null);

  const schedule = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const ch = chart.current;
      if (!ch) return;
      const r = ch.render();
      const now = performance.now();
      times.current = [...times.current.filter((t) => now - t < 1000), now];
      setStats((s) => ({ ...s, rust: r.rust, blit: r.blit, fps: times.current.length }));
      drawOverlay();
    });
  };

  // create once, follow the box size
  useEffect(() => {
    let off = false, ro: ResizeObserver | null = null;
    const el = box.current!;
    const size = () => ({ w: Math.floor(el.clientWidth), h: Math.floor(el.clientHeight), dpr: window.devicePixelRatio || 1 });
    const s = size();
    NovaChart.create(base.current!, s.w, s.h, s.dpr).then((ch) => {
      if (off) return ch.dispose();
      chart.current = ch;
      ro = new ResizeObserver(() => {
        const z = size();
        ch.resize(z.w, z.h, z.dpr);
        over.current!.width = Math.round(z.w * z.dpr);
        over.current!.height = Math.round(z.h * z.dpr);
        over.current!.style.width = `${z.w}px`;
        over.current!.style.height = `${z.h}px`;
        schedule();
      });
      ro.observe(el);
    }).catch((e) => setErr(String(e)));
    return () => {
      off = true;
      ro?.disconnect();
      chart.current?.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    chart.current?.setDark(theme === "dark");
    schedule();
  }, [theme]);

  useEffect(() => {
    let off = false;
    const go = () => {
      const ch = chart.current;
      if (!ch) return void setTimeout(go, 50);
      api.get<{ bars: Bar[] }>(`/bars/${sym}/${tf}?n=5000`).then((r) => {
        if (off) return;
        ch.setBars(r.bars, TF_SEC[tf]);
        ch.setSymbol(sym, symbols.find((s) => s.symbol === sym)?.digits ?? 2);
        ch.setDark(document.documentElement.dataset.theme === "dark");
        setStats((s) => ({ ...s, bars: r.bars.length }));
        schedule();
      }).catch((e) => setErr(String(e)));
    };
    go();
    return () => {
      off = true;
    };
  }, [sym, tf, symbols]);

  const pos = (e: React.PointerEvent | React.WheelEvent) => {
    const r = box.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  return (
    <Page crumb="Chart lab" title="Nova chart — phase 0"
      intro="The new chart engine: drawn by Rust compiled to WebAssembly — the same code renders the server-side backtest screenshots. Drag to pan, wheel to zoom.">
      <div className="lab-bar">
        <select value={sym} onChange={(e) => setSym(e.target.value)}>{symbols.map((s) => <option key={s.symbol}>{s.symbol}</option>)}</select>
        <div className="tf-pill inline">{TFS.map((t) => <button key={t} className={tf === t ? "on" : ""} onClick={() => setTf(t)}>{t}</button>)}</div>
        <span className="lab-stats">
          {stats.bars.toLocaleString()} bars · Rust {stats.rust.toFixed(1)} ms · blit {stats.blit.toFixed(1)} ms · {stats.fps} fps
          {hover && <> · <b>{hover.time}</b> O {hover.o} H {hover.h} L {hover.l} C {hover.c}</>}
        </span>
      </div>
      {err && <div className="warn">{err}</div>}
      <div ref={box} className="lab-chart"
        onPointerDown={(e) => { drag.current = e.clientX; (e.target as HTMLElement).setPointerCapture(e.pointerId); }}
        onPointerUp={() => { drag.current = null; drawOverlay(); }}
        onPointerLeave={() => { mouse.current = null; drawOverlay(); }}
        onPointerMove={(e) => {
          mouse.current = pos(e);
          if (drag.current !== null && chart.current) {
            chart.current.pan(e.clientX - drag.current);
            drag.current = e.clientX;
            schedule();
          } else drawOverlay();
        }}
        onWheel={(e) => { chart.current?.zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12, pos(e).x); schedule(); }}>
        <canvas ref={base} />
        <canvas ref={over} className="lab-overlay" />
      </div>
    </Page>
  );
}
