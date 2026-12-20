import { useEffect, useRef, useState } from "react";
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
