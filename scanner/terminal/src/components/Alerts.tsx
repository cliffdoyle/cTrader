import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Radar, X } from "lucide-react";
import { api } from "../api";
import type { AlertFeed } from "../types";

type Toast = { key: string; kind: "price" | "scanner"; symbol: string; title: string; body: string; t: string };

function chime() {
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(880, ctx.currentTime);
    o.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.45);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.5);
  } catch {
    /* audio blocked until the user interacts */
  }
}

/** Polls the alert feed: unread count for the sidebar badge, toasts (and a soft chime) for new events. */
export function useAlerts(enabled: boolean) {
  const [feed, setFeed] = useState<AlertFeed | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const last = useRef<{ scan: number; price: number } | null>(null);
  const load = useCallback(async () => {
    try {
      const f = await api.get<AlertFeed>("/alerts/feed?limit=60");
      setFeed(f);
      const maxScan = Math.max(0, ...f.scanner.map((n) => n.id)), maxPrice = Math.max(0, ...f.price.map((e) => e.id));
      if (last.current) {
        const fresh: Toast[] = [
          ...f.price.filter((e) => e.id > last.current!.price).map((e) => ({ key: `p${e.id}`, kind: "price" as const, symbol: e.symbol, title: e.title, body: e.body, t: e.t })),
          ...f.scanner.filter((n) => n.id > last.current!.scan && n.popup).map((n) => ({ key: `s${n.id}`, kind: "scanner" as const, symbol: n.symbol, title: n.title, body: n.body, t: n.t })),
        ];
        if (fresh.length) {
          setToasts((t) => [...fresh.slice(0, 4), ...t].slice(0, 5));
          if (localStorage.getItem("nova.sound") !== "off") chime();
        }
      }
      last.current = { scan: Math.max(maxScan, last.current?.scan || 0), price: Math.max(maxPrice, last.current?.price || 0) };
    } catch {
      /* keep the previous feed */
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    load();
    const t = window.setInterval(load, 6000);
    return () => window.clearInterval(t);
  }, [enabled, load]);
  const markSeen = useCallback(async () => {
    if (!feed) return;
    await api.post("/alerts/seen", { scan_id: Math.max(0, ...feed.scanner.map((n) => n.id)), price_id: Math.max(0, ...feed.price.map((e) => e.id)) }).catch(() => {});
    load();
  }, [feed, load]);
  const dismiss = (key: string) => setToasts((t) => t.filter((x) => x.key !== key));
  return { feed, unread: feed?.unread || 0, toasts, dismiss, reload: load, markSeen };
}

export function Toasts({ toasts, dismiss }: { toasts: Toast[]; dismiss: (k: string) => void }) {
  useEffect(() => {
    if (!toasts.length) return;
    const t = window.setTimeout(() => dismiss(toasts[toasts.length - 1].key), 12000);
    return () => window.clearTimeout(t);
  }, [toasts, dismiss]);
  const open = (sym: string) => {
    localStorage.setItem("nova.sym", sym);
    window.location.hash = "#/charts";
    window.dispatchEvent(new CustomEvent("nova-symbol", { detail: sym }));
  };
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.key} className={`toast ${t.kind}`} onClick={() => open(t.symbol)}>
          <span className="toast-ic">{t.kind === "price" ? <Bell size={15} /> : <Radar size={15} />}</span>
          <div className="toast-txt">
            <b>{t.title}</b>
            <span>{t.body}</span>
          </div>
          <button className="icon-btn" onClick={(e) => { e.stopPropagation(); dismiss(t.key); }}><X size={13} /></button>
        </div>
      ))}
    </div>
  );
}
