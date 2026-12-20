import { useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Eye, EyeOff, Loader2, Moon, ShieldCheck, Sparkles, Sun } from "lucide-react";
import { api } from "../api";
import { BRAND } from "../brand";
import { useTheme } from "../lib/theme";
import type { User } from "../types";

/** Decorative chart for the hero (shapes only — no market data or prices). */
function HeroChart() {
  const candles = useMemo(() => {
    const out: { x: number; o: number; c: number; h: number; l: number }[] = [];
    let p = 210;
    const path = [0, -6, -4, 5, -9, -12, -7, 3, -14, -10, -16, 8, 4, 12, 6, -5, 10, 14, -6, 12, 16, -4, 9, 13, -8, 6, 11, 15];
    path.forEach((d, i) => {
      const o = p, c = p - d * 1.6;
      out.push({ x: 18 + i * 22, o, c, h: Math.min(o, c) - 6 - ((i * 7) % 9), l: Math.max(o, c) + 5 + ((i * 5) % 8) });
      p = c;
    });
    return out;
  }, []);
  const line = candles.map((k, i) => `${i ? "L" : "M"}${k.x},${k.c}`).join(" ");
  const lo = Math.max(...candles.slice(0, 12).map((k) => k.l)), hi = Math.min(...candles.map((k) => k.h));
  const fib = [0, 0.5, 0.75, 1].map((v) => ({ v, y: hi + (lo - hi) * v }));
  const rows = 22, step = (lo - hi) / rows;
  const prof = Array.from({ length: rows }, (_, j) => {
    const y0 = hi + j * step, y1 = y0 + step;
    return candles.filter((k, i) => i > 10 && k.h <= y1 && k.l >= y0).length + (Math.sin(j * 1.7) + 1.4) * 1.3;
  });
  const pmax = Math.max(...prof);
  return (
    <svg viewBox="0 0 640 280" preserveAspectRatio="none">
      <defs>
        <linearGradient id="hl" x1="0" x2="1"><stop offset="0" stopColor="var(--gold)" stopOpacity="0.15" /><stop offset="1" stopColor="var(--gold)" /></linearGradient>
        <linearGradient id="ha" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--gold)" stopOpacity="0.16" /><stop offset="1" stopColor="var(--gold)" stopOpacity="0" /></linearGradient>
      </defs>
      <g className="hero-prof">
        {prof.map((v, j) => (
          <rect key={j} x={636 - (v / pmax) * 120} y={hi + j * step + 1} width={(v / pmax) * 120} height={Math.max(1, step - 2)} rx="1"
            fill={v === pmax ? "var(--gold)" : "var(--dim)"} opacity={v === pmax ? 0.8 : 0.35} style={{ animationDelay: `${2 + j * 0.03}s` }} />
        ))}
      </g>
      <g className="hero-fib">
        {fib.map((f, i) => (
          <text key={f.v} x="640" y={f.y + 3} fontSize="10" fill={f.v === 0.75 ? "var(--gold)" : "var(--muted)"} fontWeight="600"
            style={{ animationDelay: `${1.6 + i * 0.15}s` }}>{f.v}</text>
        ))}
      </g>
      <g className="hero-fib">
        {fib.map((f, i) => (
          <line key={f.v} x1="250" x2="636" y1={f.y} y2={f.y} stroke={f.v === 0.75 ? "var(--gold)" : "var(--dim)"} strokeWidth={f.v === 0.75 ? 1.4 : 1}
            strokeDasharray={f.v === 0.75 ? "" : "4 5"} style={{ animationDelay: `${1.6 + i * 0.15}s` }} />
        ))}
      </g>
      {candles.map((k, i) => (
        <g key={i} className="hero-candle" style={{ animationDelay: `${0.05 * i}s` }}>
          <line x1={k.x} x2={k.x} y1={k.h} y2={k.l} stroke={k.c <= k.o ? "var(--gold-deep)" : "var(--text)"} strokeWidth="1.1" opacity="0.7" />
          <rect x={k.x - 5} y={Math.min(k.o, k.c)} width="10" height={Math.max(2, Math.abs(k.c - k.o))} rx="2"
            fill={k.c <= k.o ? "var(--gold)" : "var(--text)"} opacity={k.c <= k.o ? 0.85 : 0.8} />
        </g>
      ))}
      <path className="hero-area" d={`${line} L${candles[candles.length - 1].x},280 L${candles[0].x},280 Z`} fill="url(#ha)" />
      <path className="hero-line" d={line} fill="none" stroke="url(#hl)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle className="hero-dot" cx={candles[candles.length - 1].x} cy={candles[candles.length - 1].c} r="5" fill="var(--gold)" />
      <circle cx={candles[candles.length - 1].x} cy={candles[candles.length - 1].c} r="4.5" fill="var(--gold)" className="hero-area" />
    </svg>
  );
}

export function Login({ onDone }: { onDone: (u: User) => void }) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [theme, toggleTheme] = useTheme();
  const [mouse, setMouse] = useState({ x: 0, y: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ user: User }>("/auth/login", { login, password });
      onDone(r.user);
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const onMove = (e: React.MouseEvent) => setMouse({ x: e.clientX / window.innerWidth - 0.5, y: e.clientY / window.innerHeight - 0.5 });
  const magnet = (e: React.MouseEvent<HTMLButtonElement>) => {
    const b = btnRef.current;
    if (!b) return;
    const r = b.getBoundingClientRect();
    b.style.transform = `translate(${(e.clientX - r.left - r.width / 2) * 0.12}px, ${(e.clientY - r.top - r.height / 2) * 0.3}px)`;
  };
  const release = () => btnRef.current && (btnRef.current.style.transform = "");
  const par = (k: number) => ({ transform: `translate(${mouse.x * k}px, ${mouse.y * k}px)` });

  return (
    <div className="login" onMouseMove={onMove}>
      <div className="login-orb a" style={par(60)} />
      <div className="login-orb b" style={par(-40)} />
      <div className="login-orb c" style={par(30)} />
      <div className="login-paper" />
      <div className="login-top">
        <button className="theme-btn" onClick={toggleTheme} title={theme === "dark" ? "Light mode" : "Dark mode"}>
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>

      <section className="login-hero">
        <div className="login-brand">
          <img src="/app/logo.svg" alt="" />
          <div><b>{BRAND.name}</b><span>{BRAND.product}</span></div>
        </div>
        <div className="login-copy">
          <span className="eyebrow"><Sparkles size={12} /> Your private trading desk</span>
          <h1>Trade with <em>clarity</em>,<br />not noise.</h1>
          <p>Every market on one elegant chart — structure, liquidity and imbalances graded for you, with risk sized to the cent before you ever press buy.</p>
          <div className="hero-art">
            <HeroChart />
            <div className="float-card" style={{ left: "6%", top: "8%", animationDelay: "1.2s, 2s", ...par(-14) }}>
              <i><Check size={14} /></i><div>Liquidity swept<small>Previous-day high</small></div>
            </div>
            <div className="float-card gold" style={{ left: "52%", top: "40%", animationDelay: "1.8s, 2.6s", ...par(18) }}>
              <i><Sparkles size={13} /></i><div>Imbalance at 0.75<small>Entry zone in play</small></div>
            </div>
            <div className="float-card" style={{ right: "2%", top: "-6%", animationDelay: "2.4s, 3.2s", ...par(-22) }}>
              <i><ShieldCheck size={14} /></i><div>Risk sized<small>Exactly 1% of your account</small></div>
            </div>
          </div>
        </div>
        <div className="login-foot">
          <span><ShieldCheck size={14} /> Read-only broker connection</span>
          <span>Times in New York</span>
          <span>46 markets live</span>
        </div>
      </section>

      <section className="login-side">
        <form className="login-card" onSubmit={submit}>
          <span className="eyebrow" style={{ alignSelf: "flex-start" }}>Members</span>
          <h2>Welcome back</h2>
          <p className="lead">Sign in to continue to your terminal.</p>
          <div className="float-field">
            <input id="lg-user" placeholder=" " autoFocus autoComplete="username" value={login} onChange={(e) => setLogin(e.target.value)} />
            <label htmlFor="lg-user">Username or email</label>
          </div>
          <div className="float-field">
            <input id="lg-pw" placeholder=" " type={show ? "text" : "password"} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <label htmlFor="lg-pw">Password</label>
            <button type="button" className="eye" onClick={() => setShow((v) => !v)} title={show ? "Hide password" : "Show password"}>
              {show ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          {err && <div className="size-warn">{err}</div>}
          <button ref={btnRef} className="primary-btn wide magnet" disabled={busy || !login || !password} onMouseMove={magnet} onMouseLeave={release}>
            <span className="shine" />
            {busy ? <Loader2 size={16} className="spin" /> : null} Sign in {!busy && <ArrowRight size={16} className="arrow" />}
          </button>
          <div className="divider">invitation only</div>
          <p className="footnote tc">No account yet? Ask your admin for an invitation.</p>
        </form>
      </section>
    </div>
  );
}
