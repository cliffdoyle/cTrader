export type User = {
  id: number;
  login: string;
  name: string;
  role: "admin" | "member";
  status: "active" | "disabled";
  plan: string;
  expires_at: string | null;
  created_at: string | null;
  last_login: string | null;
};

export type AIStatus = { configured: boolean; provider: string | null; model: string | null; daily_limit: number };

export type Spec = {
  lot_units: number;
  base?: string;
  quote?: string;
  min_lots?: number;
  step_lots?: number;
  max_lots?: number;
  description?: string;
};

export type SymbolInfo = {
  symbol: string;
  class: string;
  group: string;
  digits: number;
  pip: number;
  spread: number;
  unit: "pips" | "pts";
  spec: Spec;
  spec_source: "broker" | "estimate";
  scanner: boolean;
};

export type Quote = {
  bid: number | null;
  ask: number | null;
  t: string | null;
  live: boolean;
  day_open: number | null;
  chg_pct: number | null;
  /** Forming 1-minute bar built by the server from every tick (live stream only). */
  m1?: { time: number; open: number; high: number; low: number; close: number } | null;
};

export type Bar = { time: number; open: number; high: number; low: number; close: number; volume: number };

/** Automation: the connected trading account (`/api/v2/trade/state`). */
export type TradeSettings = {
  enabled: boolean; account: string; max_risk_pct: number; daily_loss_pct: number; max_positions: number;
  default_risk_pct: number; signals: "auto" | "approve" | "off";
};
export type TradePosition = { id: number; symbol: string; side: "buy" | "sell"; volume: number; lots: number | null; entry: number | null;
  sl: number | null; tp: number | null; opened: number; pnl: number; comment?: string };
export type TradeOrder = { id: number; symbol: string; side: "buy" | "sell"; type: string; lots: number | null; price: number | null;
  sl: number | null; tp: number | null; created: number };
export type TradeSignal = { id: string; strategy: string; symbol: string; dir: "long" | "short"; t_entry: number; entry: number;
  stop: number; target: number; created_at: string; expires_at: number; status: string; message: string };
export type TradeLog = { id: number; t: string; kind: string; symbol: string | null; side: string | null; status: string; message: string };
/** An executed trade from the journal (`/api/v2/trade/trades`). `ev` = the engine's setup evidence for signal trades. */
export type JournalTrade = {
  id: number; symbol: string; side: "buy" | "sell"; dir: "long" | "short"; lots: number | null; source: string; signal_id: string | null;
  opened: number; entry: number | null; sl: number | null; tp: number | null; status: "open" | "closed" | "unknown";
  closed: number | null; exit: number | null; pnl: number | null; r: number | null; price?: number; outcome: "target" | "stop" | "closed" | null;
  plan: { entry: number | null; sl: number | null; tp: number | null; risk: number | null; risk_pct: number | null; currency: string | null };
  signal: { t_entry: number; entry: number; stop: number; target: number } | null;
  ev: {
    grade?: string; window: string; ws: number; we: number;
    zone?: { tf: string; lo: number; hi: number; formed: number; tap_t: number } | null;
    sweep?: { kind: string; side: string; level: number; t: number } | null;
    gap?: { tf_secs: number; lo: number; hi: number };
  } | null;
};
export type TradeAdvice = { action: "hold" | "protect" | "reduce" | "exit" | "review"; summary: string; points: string[];
  stop: number | null; answer?: string; at: number };
export type TradeState = {
  settings: TradeSettings; allow_live: boolean; app_ready: boolean; connected: boolean; error?: string;
  account?: { login: string; balance: number; equity: number; currency: string; leverage: number; live: boolean; broker: string } | null;
  positions?: TradePosition[]; orders?: TradeOrder[];
  day?: { start: number; start_equity: number; pnl: number; pct: number; limit_pct: number; halted: boolean };
  signals: TradeSignal[]; log: TradeLog[]; engine: ScanEngine | null;
};
export type TradePreview = { symbol: string; side: "buy" | "sell"; type: string; entry: number; sl: number; tp: number | null; volume: number;
  lots: number; risk: number; risk_pct: number | null; risk_req: number | null; reward: number | null; rr: number | null; currency: string; bid: number; ask: number;
  digits: number; ok: boolean; reasons: string[]; account: string };

export type TF = "m1" | "m5" | "m15" | "m30" | "h1" | "h4" | "d1" | "w1";

export type Highlight =
  | { type: "zone"; low: number; high: number; dir?: string; label?: string }
  | { type: "level"; price: number; label?: string }
  | { type: "range"; low: number; high: number; label?: string }
  | { type: "position"; entry: number; stop: number; target?: number | null; dir?: string;
      /** draw from this time (a trade's entry) instead of the last 120 candles; `levels` adds tagged SL / TP lines */
      t0?: number; levels?: boolean };

export type CheckItem = {
  id: string;
  label: string;
  status: "pass" | "fail" | "info";
  detail: string;
  highlight: Highlight | null;
  tf: string | null;
};

export type Analysis = {
  symbol: string;
  bias: string | null;
  stage?: string | null;
  score: number | null;
  checklist: CheckItem[];
  as_of: string | null;
  note: string;
};

export type AIReview = {
  verdict: "take" | "wait" | "skip";
  summary: string;
  items: { ref?: string; comment: string }[];
  answer?: string;
};

/** The live IFVG engine (`/scanner`, `/trade/state`). */
export type ScanEngine = { status: string; loaded: number; markets: number; last_scan: number | null; scan_ms: number | null; error: string | null };
export type ScanRow = { symbol: string; stage: "entry" | "ready" | "sweep" | "tap" | "bias" | "none"; side: "long" | "short" | null; window: string | null;
  active: boolean; t: number };


export type PriceAlert = {
  id: number; symbol: string; cond: "above" | "below" | "cross"; price: number; note: string; email: number; active: number;
  created_at: string; triggered_at: string | null;
};
export type AlertEvent = { id: number; alert_id: number; symbol: string; title: string; body: string; price: number; t: string };
export type ScanNote = { id: number; symbol: string; title: string; body: string; t: string; stage: string; setup_id: string; popup: boolean };
/** An A+ setup valid right now (`/alerts/feed` → setups): waiting for its IFVG, or its trade running. */
export type LiveSetup = { kind: "ready" | "entry"; symbol: string; side: "long" | "short"; grade: string; t: string; title: string; body: string };
export type AlertFeed = { scanner: ScanNote[]; price: AlertEvent[]; seen: { scan_id: number; price_id: number }; unread: number; setups?: LiveSetup[] };

export type BtStats = {
  trades: number; wins: number; losses: number; breakevens: number; win_rate: number; total_r: number; avg_r: number;
  profit_factor: number | null; max_dd_r: number; net_pct: number; max_dd_pct: number; recovery_factor: number | null;
  avg_hold_h: number; best_month_pct: number | null; worst_month_pct: number | null; positive_months: number; months: number;
  from: number | null; to: number | null; elapsed_ms?: number; bars?: number;
};
export type TradeEvidence = {
  window: "asian" | "ny"; ws: number; we: number; bias_t: number; stop: string; target: string; liq_t: number | null;
  zone: { tf: string; lo: number; hi: number; formed: number; tap_t: number } | null;
  sweep: { kind: string; side: "high" | "low"; level: number; t: number } | null;
  leg: { t0: number; p0: number; t1: number; p1: number };
  gap: { tf_secs: number; lo: number; hi: number; t0: number; t1: number };
  inv: { tf_secs: number; t0: number; t1: number };
};
export type LabStats = { n: number; avg: number | null; win: number | null; total: number };
export type LabResult = {
  periods: { tune: string; validate: string; lock: string };
  baseline: { tune: LabStats; validate: LabStats; lock: { n: number } };
  features: { name: string; numeric: boolean; spread: number; buckets: { label: string; tune: LabStats; validate: LabStats; lock_n: number; idx: number[] }[] }[];
  rules: { rule: string; feature: string; tune: LabStats; validate: LabStats; t: number; kept: number; holds: boolean }[];
  trades: number; note: string;
};
export type BtTrade = {
  symbol: string; dir: "long" | "short"; t_setup: number; t_entry: number; t_exit: number; entry: number; stop: number; target: number;
  exit: number; r: number; outcome: string; range_low: number; range_high: number; fvg: [number, number] | null;
  ev?: TradeEvidence;
  /** position in result.trades (the screenshot API's index) */
  idx?: number;
};
export type BtMonteCarlo = {
  runs: number; dd_actual_pct: number; dd_pct: number[]; p_dd_over_20: number; p_dd_over_30: number; dd_hist: [number, number][];
  net_pct: number[]; loss_runs: number; fan: { k: number; actual: number; p5: number; p25: number; p50: number; p75: number; p95: number }[];
};
export type BtResult = {
  engine: string; strategy: string; params: Record<string, unknown>; risk_pct: number; elapsed_ms: number; bars: number; load_s: number;
  summary: BtStats; by_symbol: Record<string, BtStats>; in_sample: BtStats | null; out_sample: BtStats | null; split_at: number | null;
  monthly: { m: string; pct: number; r: number; n: number }[]; equity: [number, number][]; monte_carlo: BtMonteCarlo | null;
  trades: BtTrade[]; symbols: string[]; tf: string; period: [number, number];
};
export type BtJob = {
  id: string; user_id: number; name: string; created_at: string; status: "queued" | "loading" | "running" | "done" | "error";
  progress: number; message: string; settings: { strategy: string; symbols: string[]; tf: string; start: number; end: number;
    params: Record<string, unknown>; risk_pct: number; split_at: number | null };
  summary: BtStats | null; result?: BtResult | null;
};
export type ParamSpec = { label: string; type: "number" | "int" | "bool" | "choice"; default: number | boolean | string; min?: number; max?: number; step?: number; choices?: string[]; labels?: string[]; help?: string };
export type BtStrategy = {
  name: string; about: string; params: Record<string, ParamSpec>; guide?: string[]; tested?: string;
  /** multi-timeframe strategies: timeframe → warm-up days (the last one is the fill timeframe) */
  tfs?: Record<string, number>; tf_label?: string; defaults?: { symbols: string[]; start: string; split: string };
};
export type BtMeta = { strategies: Record<string, BtStrategy>; timeframes: string[]; engine: boolean;
  /** per strategy: named parameter sets ("live" = the rule the live engine trades) */
  presets?: Record<string, Record<string, Record<string, number | boolean | string>>> };
