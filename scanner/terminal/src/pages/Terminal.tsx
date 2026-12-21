import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Flag } from "lucide-react";
import { api } from "../api";
import type { AIStatus, Analysis, CheckItem, Highlight, PriceAlert, Quote, ScanEngine, ScanRow, SymbolInfo, TF } from "../types";
import { ChartPanel } from "../components/chart/ChartPanel";
import { NovaChartPanel } from "../components/chart/NovaChartPanel";
import type { Drawing, DrawingLayer } from "../components/chart/drawings";
import { SymbolPicker } from "../components/SymbolPicker";
import { SetupCard } from "../components/panels/SetupCard";
import { ScannerCard } from "../components/panels/ScannerCard";
import { SizeCard } from "../components/panels/SizeCard";
import { AIReviewPanel } from "../components/panels/AIReview";
import { CommunityVote } from "../components/panels/CommunityVote";
import { TF_LABEL } from "../lib/time";
import { tradeFocus, type TradeFocus } from "../lib/tradeFocus";
import { TradeFocusBar } from "../components/TradeJournal";

export function Terminal({ symbols, quotes, ai, admin }: { symbols: SymbolInfo[]; quotes: Record<string, Quote>; ai: AIStatus | null; admin?: boolean }) {
  const [symbol, setSymbol] = useState(() => localStorage.getItem("nova.sym") || "NAS100");
  const [tf, setTf] = useState<TF>(() => (localStorage.getItem("nova.tf") as TF) || "m15");
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [aLoading, setALoading] = useState(false);
  const [scan, setScan] = useState<ScanRow[]>([]);
  const [scanEngine, setScanEngine] = useState<ScanEngine | null>(null);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [activeCheck, setActiveCheck] = useState<string | null>(null);
  const [selection, setSelection] = useState<Drawing | null>(null);
  const [drawings, setDrawings] = useState<Drawing[]>([]);
  const [favs, setFavs] = useState<string[]>([]);
  const [flags, setFlags] = useState<string[]>([]);
  const [aiOpen, setAiOpen] = useState(false);
  const [alerts, setAlerts] = useState<PriceAlert[]>([]);
  const layerRef = useRef<DrawingLayer | null>(null);
  // a trade opened from the Trades list: its entry / SL / TP on the chart and a live bar with the way back
  const [focus, setFocus] = useState<TradeFocus | null>(() => (admin ? tradeFocus() : null));
  useEffect(() => {
    const f = () => setFocus(admin ? tradeFocus() : null);
    window.addEventListener("nova-focus", f);
    return () => window.removeEventListener("nova-focus", f);
  }, [admin]);
  // Nova is the default engine since phase 2 (a new key, so the earlier saved "classic" does not stick)
  const [engine, setEngine] = useState<"classic" | "nova">(() => (localStorage.getItem("nova.engine.v2") === "classic" ? "classic" : "nova"));
  useEffect(() => localStorage.setItem("nova.engine.v2", engine), [engine]);

  const loadAlerts = useCallback(() => {
    api.get<{ alerts: PriceAlert[] }>("/alerts").then((r) => setAlerts(r.alerts)).catch(() => {});
  }, []);
  useEffect(() => {
    loadAlerts();
    const t = window.setInterval(loadAlerts, 20_000);
    const pick = (e: Event) => setSymbol((e as CustomEvent<string>).detail);
    window.addEventListener("nova-symbol", pick);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("nova-symbol", pick);
    };
  }, [loadAlerts]);
  const alertAt = (price: number) =>
    api.post("/alerts", { symbol: symbol, cond: "cross", price, note: "Line on the chart" }).then(loadAlerts).catch((e) => window.alert(e.message));

  const sym = symbols.find((s) => s.symbol === symbol) || symbols[0];
  useEffect(() => localStorage.setItem("nova.sym", symbol), [symbol]);
  useEffect(() => localStorage.setItem("nova.tf", tf), [tf]);
  useEffect(() => {
    api.get<{ prefs: { favs?: string[]; flags?: string[] } }>("/prefs").then((r) => {
      setFavs(r.prefs.favs || ["NAS100", "US30", "XAUUSD", "EURUSD"]);
      setFlags(r.prefs.flags || []);
    }).catch(() => {});
  }, []);
  const savePrefs = (next: { favs: string[]; flags: string[] }) => api.put("/prefs", { prefs: next }).catch(() => {});
  const toggleFav = (s: string) => {
    const next = favs.includes(s) ? favs.filter((x) => x !== s) : [...favs, s];
    setFavs(next);
    savePrefs({ favs: next, flags });
  };
  const toggleFlag = (s: string) => {
    const next = flags.includes(s) ? flags.filter((x) => x !== s) : [...flags, s];
    setFlags(next);
    savePrefs({ favs, flags: next });
  };

  const loadAnalysis = useCallback(() => {
    if (!sym) return;
    setALoading(true);
    api.get<Analysis>(`/analysis/${sym.symbol}`).then(setAnalysis).catch(() => setAnalysis(null)).finally(() => setALoading(false));
  }, [sym]);
  useEffect(() => {
    setHighlight(null);
    setActiveCheck(null);
    setAnalysis(null);
    loadAnalysis();
    const t = window.setInterval(loadAnalysis, 20_000); // the engine re-scans every closed minute
    return () => window.clearInterval(t);
  }, [loadAnalysis]);
  useEffect(() => {
    const load = () => api.get<{ rows: ScanRow[]; engine: ScanEngine | null }>("/scanner").then((r) => {
      setScan(r.rows);
      setScanEngine(r.engine);
    }).catch(() => {});
    load();
    const t = window.setInterval(load, 20_000);
    return () => window.clearInterval(t);
  }, []);

  const pickCheck = (c: CheckItem | null) => {
    if (!c || activeCheck === c.id) {
      setActiveCheck(null);
      setHighlight(null);
      return;
    }
    setActiveCheck(c.id);
    setHighlight(c.highlight);
  };
  const onSelection = useCallback((d: Drawing | null) => setSelection(d), []);
  const onDrawings = useCallback((items: Drawing[]) => setDrawings(items), []);

  const focusHl = useMemo<Highlight | null>(() => (focus && sym && focus.symbol === sym.symbol
    ? { type: "position", entry: focus.entry, stop: focus.sl ?? focus.entry, target: focus.tp, dir: focus.dir, t0: focus.opened, levels: true }
    : null), [focus, sym]);
  if (!sym) return <div className="page"><div className="empty">Loading markets…</div></div>;
  const liveCount = Object.values(quotes).filter((q) => q.live).length;

  const engineToggle = (
    <div className="tf-pill engine-pill" title="Chart engine: Nova (Rust/WebAssembly — drawing tools, ICT overlays) or Classic (lightweight-charts)">
      <button className={engine === "nova" ? "on" : ""} onClick={() => setEngine("nova")}>Nova</button>
      <button className={engine === "classic" ? "on" : ""} onClick={() => setEngine("classic")}>Classic</button>
    </div>
  );
  const panelProps = {
    sym, tf, setTf, quote: quotes[sym.symbol], highlight: focusHl || highlight, onSelection, onDrawings,
    aiOpen, onAI: () => setAiOpen((v) => !v), alerts, onAlertAt: alertAt, headExtra: engineToggle, canTrade: admin,
    left: (
      <>
        <SymbolPicker symbols={symbols} quotes={quotes} current={sym} onPick={setSymbol} favs={favs} toggleFav={toggleFav} />
        <button className={`icon-pill flag ${flags.includes(sym.symbol) ? "on" : ""}`} title="Flag this market (shows in the scanner card)"
          onClick={() => toggleFlag(sym.symbol)}><Flag size={15} /></button>
      </>
    ),
    overlay: (
      <>
        {focus && <TradeFocusBar focus={focus} ai={!!ai?.configured} />}
        {aiOpen && (
          <AIReviewPanel status={ai} symbol={sym.symbol} tf={tf} tfLabel={TF_LABEL[tf]} analysis={analysis} drawings={drawings}
            active={activeCheck} onPick={pickCheck} onClose={() => setAiOpen(false)} />
        )}
      </>
    ),
    bottomRight: <CommunityVote symbol={sym.symbol} />,
  };

  return (
    <div className="term">
      {engine === "nova"
        ? <NovaChartPanel {...panelProps} />
        : <ChartPanel {...panelProps} layerRef={layerRef} />}
      <aside className="term-side">
        <SetupCard data={analysis} loading={aLoading} active={activeCheck} onPick={pickCheck} onRefresh={loadAnalysis} />
        <ScannerCard rows={scan} flags={flags} current={sym.symbol} onPick={setSymbol} live={liveCount} engine={scanEngine} />
        <SizeCard sym={sym} quotes={quotes} position={selection} />
      </aside>
    </div>
  );
}
