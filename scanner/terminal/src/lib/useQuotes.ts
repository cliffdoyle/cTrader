import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { Quote } from "../types";

/** Live quotes for every market, polled every second while the tab is visible. */
export function useQuotes(enabled: boolean) {
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const [ok, setOk] = useState(true);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      if (document.visibilityState === "visible") {
        try {
          const r = await api.get<{ quotes: Record<string, Quote> }>("/quotes");
          if (!stop) {
            setQuotes(r.quotes);
            setOk(true);
          }
        } catch {
          if (!stop) setOk(false);
        }
      }
      timer.current = window.setTimeout(tick, 1000);
    };
    tick();
    return () => {
      stop = true;
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [enabled]);
  return { quotes, ok };
}

type Streamed = Pick<Quote, "bid" | "ask" | "t" | "live" | "m1"> & { sym: string };

/** One market's quote pushed by the server as ticks arrive (≤ 10 a second, with the tick-exact forming 1-minute
 * bar), merged over the polled quote. While the stream is down or the tab hidden the polled quote is used. */
export function useLiveQuote(symbol: string, polled: Quote | undefined): Quote | undefined {
  const [live, setLive] = useState<Streamed | null>(null);
  useEffect(() => {
    let es: EventSource | null = null;
    let retry = 0, backoff = 2000;
    const open = () => {
      if (es || document.visibilityState !== "visible" || typeof EventSource === "undefined") return;
      es = new EventSource(`/api/v2/stream/${encodeURIComponent(symbol)}`);
      es.onopen = () => (backoff = 2000);
      es.onmessage = (e) => {
        try {
          setLive({ ...JSON.parse(e.data), sym: symbol });
        } catch {
          /* ignore a malformed event */
        }
      };
      // the browser retries network drops itself, but gives up for good on an HTTP error (502 while the server restarts, 401)
      es.onerror = () => {
        if (es?.readyState !== EventSource.CLOSED) return;
        es = null;
        retry = window.setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 30_000);
      };
    };
    const close = () => {
      window.clearTimeout(retry);
      es?.close();
      es = null;
    };
    const onVis = () => (document.visibilityState === "visible" ? open() : close());
    open();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      close();
    };
  }, [symbol]);
  return useMemo(() => {
    if (!live || live.sym !== symbol || !live.t) return polled;
    if (polled?.t && Date.parse(polled.t) > Date.parse(live.t)) return polled;
    return { day_open: null, chg_pct: null, ...polled, bid: live.bid, ask: live.ask, t: live.t, live: live.live, m1: live.m1 };
  }, [live, polled, symbol]);
}
