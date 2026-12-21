import { useEffect, useState } from "react";
import { BellRing, Loader2, Smartphone } from "lucide-react";
import { api } from "../api";
import { deviceState, disablePush, enablePush, isStandalone, pushSupported } from "../lib/push";

const KINDS: [string, string][] = [
  ["entry", "IFVG entries"], ["exit", "IFVG results (target / stop)"], ["sweep", "Liquidity swept in a window"],
  ["tap", "HTF FVG tapped"], ["bias", "Window opens with a bias"], ["trade", "My trades (fills, closes, halts)"], ["price", "My price alerts"],
];

/** Phone / desktop notifications for this device (web push to the installed terminal). */
export function PushCard({ admin }: { admin: boolean }) {
  const [state, setState] = useState<{ endpoint: string; kinds: string[] } | null | undefined>(undefined);
  const [kinds, setKinds] = useState<string[]>(["entry", "exit", "sweep", "trade", "price"]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    deviceState().then((s) => {
      setState(s);
      if (s) setKinds(s.kinds);
    }).catch(() => setState(null));
  }, []);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      if (done) setMsg(done);
      const s = await deviceState();
      setState(s);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (k: string) => setKinds((v) => (v.includes(k) ? v.filter((x) => x !== k) : [...v, k]));
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  return (
    <section className="card">
      <header className="card-head"><span>Phone notifications</span><Smartphone size={14} className="gold" /></header>
      {!pushSupported() ? (
        <p className="small muted">{ios && !isStandalone()
          ? "On iPhone: tap Share → Add to Home Screen, open Nova from the Home Screen, then switch notifications on here."
          : "This browser can't receive notifications."}</p>
      ) : (
        <>
          <p className="small muted">Alerts reach this device even when Nova is closed.{ios && !isStandalone() ? " On iPhone, add Nova to the Home Screen first." : ""}</p>
          <div className="kind-grid">
            {KINDS.filter(([k]) => k !== "trade" || admin).map(([k, label]) => (
              <label key={k} className="check-line"><input type="checkbox" checked={kinds.includes(k)} onChange={() => toggle(k)} /><span>{label}</span></label>
            ))}
          </div>
          <div className="trade-controls">
            <button className="primary-btn" disabled={busy || state === undefined} onClick={() => run(() => enablePush(kinds), state ? "Saved" : "Notifications on for this device")}>
              {busy ? <Loader2 size={15} className="spin" /> : <BellRing size={15} />} {state ? "Save" : "Turn on"}
            </button>
            {state && <button className="ghost-btn" disabled={busy} onClick={() => run(() => api.post("/push/test", {}), "Test sent")}>Send test</button>}
            {state && <button className="ghost-btn danger" disabled={busy} onClick={() => run(disablePush, "Notifications off for this device")}>Turn off</button>}
          </div>
        </>
      )}
      {msg && <p className="small muted">{msg}</p>}
    </section>
  );
}
