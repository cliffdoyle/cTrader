import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type LogicalRange, type MouseEventParams,
  type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import { BellPlus, Camera, Check, Layers, Loader2, Maximize2, Minimize2, Redo2, Sparkles, Undo2 } from "lucide-react";
import { api } from "../../api";
import type { Bar, Highlight, PriceAlert, Quote, SymbolInfo, TF } from "../../types";
import { TF_SEC, axisLabel, crossLabel, dispTime, fmtPrice, nyZoneTag } from "../../lib/time";
import { liveBar } from "../../lib/liveBars";
import { useLiveQuote } from "../../lib/useQuotes";
import { ema } from "../../lib/indicators";
import { PALETTE, useTheme, type Palette } from "../../lib/theme";
import { COLORS, DrawingLayer, type Drawing, type Tool } from "./drawings";
import { ToolIcon } from "./ToolIcon";

const TFS: TF[] = ["m1", "m5", "m15", "m30", "h1", "h4", "d1", "w1"];
const TF_SHORT: Record<TF, string> = { m1: "1m", m5: "5m", m15: "15m", m30: "30m", h1: "1h", h4: "4h", d1: "1d", w1: "1w" };
const TOOLS: { tool: Tool; label: string }[] = [
  { tool: "cursor", label: "Cursor (Esc)" },
  { tool: "trend", label: "Trend line" },
  { tool: "ray", label: "Ray" },
  { tool: "hray", label: "Horizontal ray" },
  { tool: "hline", label: "Horizontal line" },
  { tool: "vline", label: "Vertical line" },
  { tool: "rect", label: "Rectangle" },
  { tool: "fib", label: "Fib retracement + volume profile" },
  { tool: "long", label: "Long position" },
  { tool: "short", label: "Short position" },
  { tool: "measure", label: "Measure" },
  { tool: "text", label: "Text" },
];
const EMA_COLORS: Record<number, string> = { 20: "#c9a23f", 50: "#4a7fb0", 200: "#8c6bc2" };
type Ind = { vol: boolean; swings: boolean; sessions: boolean; ema20: boolean; ema50: boolean; ema200: boolean; pdhl: boolean };
const IND_DEFAULT: Ind = { vol: true, swings: true, sessions: true, ema20: false, ema50: false, ema200: false, pdhl: true };
const IND_LABEL: Record<keyof Ind, string> = {
  vol: "Volume", swings: "Swing points", sessions: "Session breaks (17:00 NY)", ema20: "EMA 20", ema50: "EMA 50", ema200: "EMA 200", pdhl: "Previous day high / low",
};

const loadInd = (): Ind => {
  try {
    return { ...IND_DEFAULT, ...JSON.parse(localStorage.getItem("nova.ind") || "{}") };
  } catch {
    return IND_DEFAULT;
  }
};
const toSeries = (b: Bar) => ({ time: dispTime(b.time) as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close });
const DAILY = new Set<TF>(["d1", "w1"]);

/** Bars whose display times collide (crypto during the November DST hour) are merged so times stay strictly ascending. */
function clean(bars: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const prev = out[out.length - 1];
    if (prev && dispTime(b.time) <= dispTime(prev.time)) {
      out[out.length - 1] = { ...prev, high: Math.max(prev.high, b.high), low: Math.min(prev.low, b.low), close: b.close, volume: prev.volume + b.volume };
    } else out.push(b);
  }
  return out;
}
const toVol = (b: Bar, p: Palette) => ({ time: dispTime(b.time) as UTCTimestamp, value: b.volume, color: b.close >= b.open ? p.volUp : p.volDown });

/** Fractal swing highs/lows (3 candles each side) as small triangles, like the reference terminal. */
function swingMarkers(bars: Bar[], color: string): SeriesMarker<Time>[] {
  const out: SeriesMarker<Time>[] = [];
  const n = 3;
  for (let i = n; i < bars.length - n; i++) {
    let hi = true, lo = true;
    for (let k = i - n; k <= i + n; k++) {
      if (k === i) continue;
      if (bars[k].high >= bars[i].high) hi = false;
      if (bars[k].low <= bars[i].low) lo = false;
    }
    if (hi) out.push({ time: dispTime(bars[i].time) as UTCTimestamp, position: "aboveBar", shape: "arrowDown", color, size: 0.4 });
    if (lo) out.push({ time: dispTime(bars[i].time) as UTCTimestamp, position: "belowBar", shape: "arrowUp", color, size: 0.4 });
  }
  return out;
}

type Props = {
  sym: SymbolInfo;
  tf: TF;
  setTf: (tf: TF) => void;
  quote?: Quote;
  highlight: Highlight | null;
  onSelection: (d: Drawing | null) => void;
  onDrawings: (items: Drawing[]) => void;
  layerRef: React.MutableRefObject<DrawingLayer | null>;
  left: ReactNode;
  headExtra?: ReactNode;
  overlay?: ReactNode;
  bottomRight?: ReactNode;
  aiOpen: boolean;
  onAI: () => void;
  alerts?: PriceAlert[];
  onAlertAt?: (price: number) => void;
};

export function ChartPanel({ sym, tf, setTf, quote: polled, highlight, onSelection, onDrawings, layerRef, left, headExtra, overlay, bottomRight, aiOpen, onAI, alerts, onAlertAt }: Props) {
  const quote = useLiveQuote(sym.symbol, polled);
  const wrapRef = useRef<HTMLDivElement>(null);
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const emaRef = useRef<Map<number, ISeriesApi<"Line">>>(new Map());
  const pdRef = useRef<IPriceLine[]>([]);
  const alertLines = useRef<IPriceLine[]>([]);
  const pdSeq = useRef(0);
  const barsRef = useRef<Bar[]>([]);
  const olderRef = useRef({ loading: false, done: false });
  const saveRef = useRef<{ sym: string; timer: number | null; items: Drawing[] | null }>({ sym: sym.symbol, timer: null, items: null });
  const [tool, setTool] = useState<Tool>("cursor");
  const [magnet, setMagnet] = useState(true);
  const [loading, setLoading] = useState(false);
  const [legend, setLegend] = useState<Bar | null>(null);
  const [ind, setInd] = useState<Ind>(loadInd);
  const [indOpen, setIndOpen] = useState(false);
  const [selected, setSelected] = useState<Drawing | null>(null);
  const [full, setFull] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<"saved" | "saving">("saved");
  const [hist, setHist] = useState({ undo: false, redo: false });
  const [theme] = useTheme();
  const palRef = useRef<Palette>(PALETTE[theme]);
  palRef.current = PALETTE[theme];
  const tfRef = useRef(tf);
  tfRef.current = tf;
  const indRef = useRef(ind);
  indRef.current = ind;

  const flushSave = useCallback(() => {
    const s = saveRef.current;
    if (s.timer) window.clearTimeout(s.timer);
    s.timer = null;
    if (s.items) {
      const items = s.items;
      s.items = null;
      api.put(`/drawings/${s.sym}`, { items }).then(() => setSaved("saved")).catch(() => {});
    }
  }, []);

  const applyMarkers = useCallback(() => {
    markersRef.current?.setMarkers(indRef.current.swings ? swingMarkers(barsRef.current, palRef.current.swing) : []);
  }, []);

  // chart + drawing layer (once)
  useEffect(() => {
    const el = elRef.current!;
    const p = palRef.current;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: p.text, fontFamily: "Inter Variable, Inter, system-ui, sans-serif", fontSize: 11 },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: p.crosshair, labelBackgroundColor: p.crosshairLabel, style: LineStyle.Dashed },
        horzLine: { color: p.crosshair, labelBackgroundColor: p.crosshairLabel, style: LineStyle.Dashed },
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.1 } },
      timeScale: {
        borderVisible: false, rightOffset: 14, barSpacing: 8, timeVisible: true, secondsVisible: false,
        tickMarkFormatter: (t: Time, kind: number) => axisLabel(t as number, kind),
      },
      localization: { timeFormatter: (t: Time) => (DAILY.has(tfRef.current) ? crossLabel(t as number, true) : `${crossLabel(t as number, false)} NY`) },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: p.up, downColor: p.down, borderVisible: true, borderUpColor: p.upBorder, borderDownColor: p.downBorder,
      wickUpColor: p.wickUp, wickDownColor: p.wickDown, priceLineColor: p.accent,
    });
    const vol = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.86, bottom: 0 } });
    markersRef.current = createSeriesMarkers(candles, []);
    const layer = new DrawingLayer(el, {
      onChange: (items) => {
        const s = saveRef.current;
        s.items = items;
        setSaved("saving");
        if (s.timer) window.clearTimeout(s.timer);
        s.timer = window.setTimeout(flushSave, 600);
        onDrawings(items);
      },
      onSelect: (d) => {
        setSelected(d ? { ...d, pts: d.pts.map((x) => ({ ...x })) } : null);
        onSelection(d);
      },
      onTool: setTool,
      onHistory: (u, r) => setHist({ undo: u, redo: r }),
    });
    layer.setTheme(p);
    candles.attachPrimitive(layer);
    chart.subscribeCrosshairMove((m: MouseEventParams) => {
      const d = m.seriesData.get(candles) as { open: number; high: number; low: number; close: number } | undefined;
      const t = m.time as number | undefined;
      setLegend(d && t ? { time: t, open: d.open, high: d.high, low: d.low, close: d.close, volume: 0 } : null);
    });
    chartRef.current = chart;
    candleRef.current = candles;
    volRef.current = vol;
    layerRef.current = layer;
    return () => {
      flushSave();
      candles.detachPrimitive(layer);
      chart.remove();
      chartRef.current = null;
      layerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyIndicators = useCallback(() => {
    const chart = chartRef.current, vol = volRef.current;
    if (!chart || !vol) return;
    const bars = barsRef.current;
    vol.applyOptions({ visible: ind.vol });
    layerRef.current?.setSessionBreaks(ind.sessions && !DAILY.has(tfRef.current));
    for (const per of [20, 50, 200]) {
      const on = ind[`ema${per}` as keyof Ind];
      let s = emaRef.current.get(per);
      if (on && !s) {
        s = chart.addSeries(LineSeries, { color: EMA_COLORS[per], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        emaRef.current.set(per, s);
      }
      if (!on && s) {
        chart.removeSeries(s);
        emaRef.current.delete(per);
      }
      if (on && s) s.setData(ema(bars, per).map((v) => ({ time: dispTime(v.time) as UTCTimestamp, value: v.value })));
    }
    applyMarkers();
  }, [ind, applyMarkers]);

  const loadPd = useCallback(async () => {
    const candles = candleRef.current;
    if (!candles) return;
    const seq = ++pdSeq.current;
    const clear = () => {
      pdRef.current.forEach((l) => candles.removePriceLine(l));
      pdRef.current = [];
    };
    clear();
    if (!ind.pdhl) return;
    try {
      const r = await api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/d1?n=3`);
      const prev = r.bars[r.bars.length - 2];
      if (!prev || candleRef.current !== candles || seq !== pdSeq.current) return;
      clear();
      for (const [price, title] of [[prev.high, "PDH"], [prev.low, "PDL"]] as const) {
        pdRef.current.push(candles.createPriceLine({ price, title, color: palRef.current.swing, lineStyle: LineStyle.Dotted, lineWidth: 1, axisLabelVisible: true }));
      }
    } catch {
      /* optional */
    }
  }, [ind.pdhl, sym.symbol]);

  // data for symbol / timeframe
  useEffect(() => {
    const candles = candleRef.current, vol = volRef.current, layer = layerRef.current, chart = chartRef.current;
    if (!candles || !vol || !layer || !chart) return;
    let cancelled = false;
    flushSave();
    saveRef.current.sym = sym.symbol;
    olderRef.current = { loading: false, done: false };
    candles.applyOptions({ priceFormat: { type: "price", precision: sym.digits, minMove: 1 / 10 ** sym.digits } });
    layer.setMeta({ digits: sym.digits, pip: sym.pip, unit: sym.unit });
    setLoading(true);
    setError(null);
    Promise.all([
      api.get<{ bars: Bar[] }>(`/bars/${sym.symbol}/${tf}?n=600`),
      api.get<{ items: Drawing[] }>(`/drawings/${sym.symbol}`).catch(() => ({ items: [] as Drawing[] })),
    ])
      .then(([r, dr]) => {
        if (cancelled) return;
        r.bars = clean(r.bars);
        barsRef.current = r.bars;
        candles.setData(r.bars.map(toSeries));
        vol.setData(r.bars.map((b) => toVol(b, palRef.current)));
        layer.setBars(r.bars, TF_SEC[tf]);
        layer.setItems(dr.items);
        onDrawings(dr.items);
        applyIndicators();
        chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, r.bars.length - 140), to: r.bars.length + 12 });
        if (!r.bars.length) setError("No candles for this market / timeframe yet");
      })
      .catch((e) => !cancelled && setError(String(e.message || e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sym.symbol, tf]);

  useEffect(() => {
    applyIndicators();
    localStorage.setItem("nova.ind", JSON.stringify(ind));
  }, [applyIndicators, ind]);
  useEffect(() => {
    loadPd();
  }, [loadPd, theme]);

  // theme switch: recolour the chart, volume, markers and drawing labels
  useEffect(() => {
    const p = PALETTE[theme];
    chartRef.current?.applyOptions({
      layout: { textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: { vertLine: { color: p.crosshair, labelBackgroundColor: p.crosshairLabel }, horzLine: { color: p.crosshair, labelBackgroundColor: p.crosshairLabel } },
    });
    candleRef.current?.applyOptions({
      upColor: p.up, downColor: p.down, borderUpColor: p.upBorder, borderDownColor: p.downBorder, wickUpColor: p.wickUp, wickDownColor: p.wickDown, priceLineColor: p.accent,
    });
    volRef.current?.setData(barsRef.current.map((b) => toVol(b, p)));
    layerRef.current?.setTheme(p);
    applyMarkers();
  }, [theme, layerRef, applyMarkers]);

  // older history when scrolling to the left edge
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const onRange = (range: LogicalRange | null) => {
      const st = olderRef.current;
      if (!range || range.from > 25 || st.loading || st.done || !barsRef.current.length) return;
      st.loading = true;
      const first = barsRef.current[0].time;
      const symAt = sym.symbol, tfAt = tf;
      api.get<{ bars: Bar[] }>(`/bars/${symAt}/${tfAt}?n=600&before=${first}`)
        .then((r) => {
          if (symAt !== saveRef.current.sym || !candleRef.current) return;
          const older = r.bars.filter((b) => b.time < first);
          if (!older.length) {
            st.done = true;
            return;
          }
          const vr = chart.timeScale().getVisibleLogicalRange();
          const before = barsRef.current.length;
          const all = clean([...older, ...barsRef.current]);
          barsRef.current = all;
          candleRef.current.setData(all.map(toSeries));
          volRef.current?.setData(all.map((b) => toVol(b, palRef.current)));
          layerRef.current?.setBars(all, TF_SEC[tfAt]);
          applyIndicators();
          const added = all.length - before;
          if (vr) chart.timeScale().setVisibleLogicalRange({ from: vr.from + added, to: vr.to + added });
        })
        .catch(() => {})
        .finally(() => (st.loading = false));
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    return () => chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
  }, [sym.symbol, tf, applyIndicators, layerRef]);

  // live forming candle from the quote stream
  useEffect(() => {
    const candles = candleRef.current, bars = barsRef.current;
    if (!candles || !quote || !bars.length) return;
    const last = bars[bars.length - 1];
    const nb = liveBar(last, quote, tf);
    if (!nb) return;
    let bar: Bar;
    if (nb.time === last.time || dispTime(nb.time) <= dispTime(last.time)) {
      bar = { ...last, high: Math.max(last.high, nb.high), low: Math.min(last.low, nb.low), close: nb.close };
      bars[bars.length - 1] = bar;
    } else {
      bar = nb;
      bars.push(bar);
      layerRef.current?.setBars(bars, TF_SEC[tf]);
    }
    candles.update(toSeries(bar));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote?.bid, quote?.t, tf, layerRef]);

  useEffect(() => {
    layerRef.current?.setHighlight(highlight);
  }, [highlight, layerRef]);

  // active price alerts on this market as dashed gold lines
  useEffect(() => {
    const candles = candleRef.current;
    if (!candles) return;
    alertLines.current.forEach((l) => candles.removePriceLine(l));
    alertLines.current = (alerts || []).filter((a) => a.active && a.symbol === sym.symbol).map((a) =>
      candles.createPriceLine({ price: a.price, title: "🔔", color: palRef.current.accent, lineStyle: LineStyle.LargeDashed, lineWidth: 1, axisLabelVisible: true }));
  }, [alerts, sym.symbol, theme]);

  const pickTool = (t: Tool) => {
    setTool(t);
    layerRef.current?.setTool(t);
  };
  const toggleMagnet = () => {
    const v = !magnet;
    setMagnet(v);
    if (layerRef.current) layerRef.current.magnet = v;
  };
  const screenshot = () => {
    const c = chartRef.current?.takeScreenshot();
    if (!c) return;
    const a = document.createElement("a");
    a.download = `${sym.symbol}-${TF_SHORT[tf]}-${new Date().toISOString().slice(0, 16).replace(":", "")}.png`;
    a.href = c.toDataURL("image/png");
    a.click();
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

  const last = barsRef.current[barsRef.current.length - 1];
  const lg = legend || last || null;
  const chg = lg ? lg.close - lg.open : 0;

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
        <span className="chip">{saved === "saving" ? "Saving…" : <><Check size={12} /> Saved</>}</span>
        <button className="icon-pill" title="Screenshot" onClick={screenshot}><Camera size={15} /></button>
        <div className="dropdown">
          <button className="icon-pill" title="Indicators" onClick={() => setIndOpen((v) => !v)}><Layers size={15} /></button>
          {indOpen && (
            <div className="menu right" onMouseLeave={() => setIndOpen(false)}>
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
          {lg && (
            <span className={`legend-ohlc ${chg >= 0 ? "up" : "down"}`}>
              O <b>{fmtPrice(lg.open, sym.digits)}</b> H <b>{fmtPrice(lg.high, sym.digits)}</b> L <b>{fmtPrice(lg.low, sym.digits)}</b> C{" "}
              <b>{fmtPrice(lg.close, sym.digits)}</b> <i>{chg >= 0 ? "+" : ""}{fmtPrice(chg, sym.digits)} ({lg.open ? ((chg / lg.open) * 100).toFixed(2) : "0"}%)</i>
            </span>
          )}
        </div>
        {selected && (
          <div className="sel-bar">
            {COLORS.map((c) => (
              <button key={c} className={`swatch ${c === selected.color ? "on" : ""}`} style={{ background: c }} onClick={() => layerRef.current?.setColor(c)} />
            ))}
            <span className="sel-sep" />
            {onAlertAt && (selected.kind === "hline" || selected.kind === "hray") && (
              <button className="sel-del bell" title="Alert when price crosses this line" onClick={() => onAlertAt(selected.pts[0].p)}><BellPlus size={15} /></button>
            )}
            <button className="sel-del" title="Delete (Del)" onClick={() => layerRef.current?.deleteSelected()}><ToolIcon tool="trash" size={16} /></button>
          </div>
        )}
        {overlay}
        {error && <div className="chart-msg">{error}</div>}
        <div className="chart-el" ref={elRef} />
        <span className="tz-tag" title="Times in New York; trading day 17:00 → 17:00 NY">{nyZoneTag()}</span>
      </div>

      <div className="chart-foot">
        <div className="tool-pill">
          {TOOLS.map((t) => (
            <button key={t.tool} title={t.label} className={tool === t.tool ? "on" : ""} onClick={() => pickTool(t.tool)}>
              <ToolIcon tool={t.tool} size={17} />
            </button>
          ))}
          <span className="tool-sep" />
          <button title="Magnet: snap to open/high/low/close" className={magnet ? "gold" : ""} onClick={toggleMagnet}><ToolIcon tool="magnet" size={17} /></button>
          <button title="Undo (Ctrl+Z)" disabled={!hist.undo} onClick={() => layerRef.current?.undo()}><Undo2 size={16} /></button>
          <button title="Redo (Ctrl+Y)" disabled={!hist.redo} onClick={() => layerRef.current?.redo()}><Redo2 size={16} /></button>
          <button title="Remove all drawings on this market" onClick={() => {
            if (layerRef.current?.items.length && window.confirm("Remove all drawings on this market?")) layerRef.current.clear();
          }}><ToolIcon tool="trash" size={17} /></button>
        </div>
        <div className="grow" />
        {bottomRight}
      </div>
    </div>
  );
}
