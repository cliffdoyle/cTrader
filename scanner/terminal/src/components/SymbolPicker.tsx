import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Search, Star } from "lucide-react";
import type { Quote, SymbolInfo } from "../types";
import { fmtPrice } from "../lib/time";

const ORDER = ["Favourites", "Indices", "Forex", "Metals", "Energy", "Crypto"];

const Row = memo(function Row({ s, q, active, fav, onPick, onFav }: {
  s: SymbolInfo; q?: Quote; active: boolean; fav: boolean; onPick: () => void; onFav: () => void;
}) {
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState<"" | "up" | "down">("");
  useEffect(() => {
    const b = q?.bid ?? null;
    if (b !== null && prev.current !== null && b !== prev.current) {
      setFlash(b > prev.current ? "up" : "down");
      const t = window.setTimeout(() => setFlash(""), 450);
      prev.current = b;
      return () => window.clearTimeout(t);
    }
    prev.current = b;
  }, [q?.bid]);
  const chg = q?.chg_pct;
  return (
    <div className={`wl-row ${active ? "active" : ""}`} onClick={onPick}>
      <button className={`wl-star ${fav ? "on" : ""}`} onClick={(e) => { e.stopPropagation(); onFav(); }} title="Favourite">
        <Star size={12} />
      </button>
      <div className="wl-sym">
        <span>{s.symbol}</span>
        <em>{s.spec.description || s.group}</em>
      </div>
      <div className={`wl-px ${flash}`}>{fmtPrice(q?.bid, s.digits)}</div>
      <div className={`wl-chg ${chg == null ? "" : chg >= 0 ? "up" : "down"}`}>{chg == null ? "—" : `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`}</div>
    </div>
  );
});

/** Symbol button + dropdown market list (search, groups, live prices, favourites). */
export function SymbolPicker({ symbols, quotes, current, onPick, favs, toggleFav }: {
  symbols: SymbolInfo[]; quotes: Record<string, Quote>; current: SymbolInfo; onPick: (s: string) => void;
  favs: string[]; toggleFav: (s: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => !boxRef.current?.contains(e.target as Node) && setOpen(false);
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", f);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", f);
      document.removeEventListener("keydown", k);
    };
  }, [open]);
  const groups = useMemo(() => {
    const f = q.trim().toUpperCase();
    const list = symbols.filter((s) => !f || s.symbol.includes(f) || (s.spec.description || "").toUpperCase().includes(f));
    const g: Record<string, SymbolInfo[]> = {};
    const favList = list.filter((s) => favs.includes(s.symbol));
    if (favList.length) g.Favourites = favList;
    for (const s of list) (g[s.group] ||= []).push(s);
    return ORDER.filter((k) => g[k]).map((k) => [k, g[k]] as const);
  }, [symbols, q, favs]);
  return (
    <div className="sym-picker" ref={boxRef}>
      <button className="sym-btn" onClick={() => setOpen((v) => !v)}>
        <b>{current.symbol}</b>
        <span>· {current.spec.description || current.group}</span>
        <ChevronDown size={15} />
      </button>
      {open && (
        <div className="sym-pop">
          <label className="wl-search">
            <Search size={14} />
            <input autoFocus placeholder="Search markets" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <div className="wl-scroll">
            {groups.map(([name, list]) => (
              <div key={name} className="wl-group">
                <button className="wl-group-head" onClick={() => setClosed({ ...closed, [name]: !closed[name] })}>
                  <ChevronRight size={13} className={closed[name] ? "" : "rot"} /> {name} <span className="muted">· {list.length}</span>
                </button>
                {!closed[name] && list.map((s) => (
                  <Row key={`${name}-${s.symbol}`} s={s} q={quotes[s.symbol]} active={s.symbol === current.symbol} fav={favs.includes(s.symbol)}
                    onPick={() => { onPick(s.symbol); setOpen(false); }} onFav={() => toggleFav(s.symbol)} />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
