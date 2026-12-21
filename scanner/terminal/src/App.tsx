import { useCallback, useEffect, useState } from "react";
import {
  Bell, BookOpen, Bot, CandlestickChart, ChevronsLeft, ChevronsRight, FlaskConical, LayoutGrid, LogOut, Moon, MoreHorizontal, Newspaper, ShieldCheck, Sparkles, Sun,
} from "lucide-react";
import { api, setUnauthorizedHandler } from "./api";
import { BRAND } from "./brand";
import type { AIStatus, SymbolInfo, User } from "./types";
import { useQuotes } from "./lib/useQuotes";
import { useTheme } from "./lib/theme";
import { Login } from "./pages/Login";
import { Members } from "./pages/Members";
import { Soon } from "./pages/Soon";
import { Automation } from "./pages/Automation";
import { AlertsPage } from "./pages/Alerts";
import { BacktestPage } from "./pages/Backtest";
import { Toasts, useAlerts } from "./components/Alerts";
import { Terminal } from "./pages/Terminal";
import { ChartLab } from "./pages/ChartLab";
import { AILab } from "./pages/AILab";
import { disablePush, pushSupported } from "./lib/push";

type Route = "charts" | "backtest" | "portfolio" | "automation" | "journal" | "alerts" | "news" | "admin" | "chart-lab" | "lab";
const ROUTES: Route[] = ["charts", "backtest", "portfolio", "automation", "journal", "alerts", "news", "admin", "chart-lab", "lab"];
const parts = () => window.location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
const route = (): Route => {
  const r = parts()[0] as Route;
  return ROUTES.includes(r) ? r : "charts";
};

const NAV: { id: Route; label: string; icon: React.ReactNode; admin?: boolean }[] = [
  { id: "charts", label: "Charts", icon: <CandlestickChart size={17} /> },
  { id: "automation", label: "Automation", icon: <Bot size={17} /> },
  { id: "alerts", label: "Alerts", icon: <Bell size={17} /> },
  { id: "backtest", label: "Backtest", icon: <FlaskConical size={17} /> },
  { id: "lab", label: "AI Lab", icon: <Sparkles size={17} />, admin: true },
  { id: "portfolio", label: "Portfolio", icon: <LayoutGrid size={17} /> },
  { id: "journal", label: "Journal", icon: <BookOpen size={17} /> },
  { id: "news", label: "News", icon: <Newspaper size={17} /> },
];
const navFor = (user: User) => NAV.filter((n) => !n.admin || user.role === "admin");
const PRIMARY: Route[] = ["charts", "automation", "alerts", "backtest"];

/** Phones: a bottom tab bar (the sidebar is hidden under 900 px) with the rest in a "More" sheet. */
function MobileNav({ page, user, onLogout, unread }: { page: Route; user: User; onLogout: () => void; unread: number }) {
  const [more, setMore] = useState(false);
  const [theme, toggleTheme] = useTheme();
  useEffect(() => setMore(false), [page]);
  const rest = navFor(user).filter((n) => !PRIMARY.includes(n.id));
  return (
    <>
      {more && (
        <div className="sheet-bg" onClick={() => setMore(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            {rest.map((n) => <a key={n.id} href={`#/${n.id}`} className={page === n.id ? "on" : ""}>{n.icon}<span>{n.label}</span></a>)}
            {user.role === "admin" && <a href="#/admin" className={page === "admin" ? "on" : ""}><ShieldCheck size={17} /><span>Admin</span></a>}
            <button onClick={toggleTheme}>{theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}<span>{theme === "dark" ? "Light mode" : "Dark mode"}</span></button>
            <button onClick={onLogout}><LogOut size={17} /><span>Sign out · {user.name || user.login}</span></button>
          </div>
        </div>
      )}
      <nav className="mnav">
        {NAV.filter((n) => PRIMARY.includes(n.id)).map((n) => (
          <a key={n.id} href={`#/${n.id}`} className={page === n.id ? "on" : ""}>
            {n.icon}<span>{n.id === "automation" ? "Auto" : n.id === "backtest" ? "Tests" : n.label}</span>
            {n.id === "alerts" && unread > 0 && <i className="side-badge">{unread > 99 ? "99+" : unread}</i>}
          </a>
        ))}
        <button className={more ? "on" : ""} onClick={() => setMore((v) => !v)}><MoreHorizontal size={17} /><span>More</span></button>
      </nav>
    </>
  );
}

function Sidebar({ page, user, onLogout, unread }: { page: Route; user: User; onLogout: () => void; unread: number }) {
  const [wide, setWide] = useState(() => localStorage.getItem("nova.sidebar") !== "narrow");
  const [theme, toggleTheme] = useTheme();
  useEffect(() => localStorage.setItem("nova.sidebar", wide ? "wide" : "narrow"), [wide]);
  const initials = (user.name || user.login).split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <nav className={`side ${wide ? "wide" : ""}`}>
      <div className="side-top">
        <a href="#/charts" className="side-logo" title={`${BRAND.name} ${BRAND.product}`}>
          <img src="/app/logo.svg" alt="" />
          {wide && <span><b>{BRAND.name}</b> {BRAND.product}</span>}
        </a>
        <button className="side-toggle" onClick={() => setWide((v) => !v)} title={wide ? "Collapse" : "Expand"}>
          {wide ? <ChevronsLeft size={15} /> : <ChevronsRight size={15} />}
        </button>
      </div>
      <div className="side-nav">
        {navFor(user).map((n) => (
          <a key={n.id} href={`#/${n.id}`} className={`side-btn ${page === n.id ? "on" : ""}`} title={n.label}>
            {n.icon}{wide && <span>{n.label}</span>}
            {n.id === "alerts" && unread > 0 && <i className="side-badge">{unread > 99 ? "99+" : unread}</i>}
          </a>
        ))}
      </div>
      <div className="side-bottom">
        <button className="side-btn" onClick={toggleTheme} title={theme === "dark" ? "Light mode" : "Dark mode"}>
          {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}{wide && <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>}
        </button>
        {user.role === "admin" && (
          <a href="#/admin" className={`side-btn ${page === "admin" ? "on" : ""}`} title="Admin">
            <ShieldCheck size={17} />{wide && <span>Admin</span>}
          </a>
        )}
        <div className="side-user" title={`${user.name} · ${user.login}`}>
          <span className="avatar">{initials}</span>
          {wide && <span className="who"><b>{user.name}</b><em>{user.role}</em></span>}
          {wide && <button className="icon-btn" onClick={onLogout} title="Sign out"><LogOut size={14} /></button>}
        </div>
        {!wide && <button className="side-btn" onClick={onLogout} title="Sign out"><LogOut size={16} /></button>}
      </div>
    </nav>
  );
}

export default function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [ai, setAi] = useState<AIStatus | null>(null);
  const [symbols, setSymbols] = useState<SymbolInfo[]>([]);
  const [page, setPage] = useState<Route>(route);
  const [sub, setSub] = useState<string | null>(parts()[1] || null);
  const { quotes } = useQuotes(!!user);
  const al = useAlerts(!!user);

  const loadMe = useCallback(() => {
    api.get<{ user: User; ai: AIStatus }>("/auth/me").then((r) => {
      setUser(r.user);
      setAi(r.ai);
    }).catch(() => setUser(null));
  }, []);
  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    loadMe();
    const f = () => {
      setPage(route());
      setSub(parts()[1] || null);
    };
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, [loadMe]);
  useEffect(() => {
    if (user) api.get<{ symbols: SymbolInfo[] }>("/symbols").then((r) => setSymbols(r.symbols)).catch(() => {});
  }, [user]);

  if (user === undefined) return <div className="boot"><img src="/app/logo.svg" alt="" /></div>;
  if (user === null)
    return (
      <Login onDone={(u) => {
        setUser(u);
        loadMe();
        const next = new URLSearchParams(window.location.hash.split("?")[1] || "").get("next");
        if (next && next.startsWith("/") && !next.startsWith("//")) window.location.href = next;
        else window.location.hash = "#/charts";
      }} />
    );
  const logout = async () => {
    if (pushSupported()) await disablePush().catch(() => {}); // this device stops receiving the member's private alerts
    await api.post("/auth/logout").catch(() => {});
    setUser(null);
  };

  return (
    <div className="app">
      <Sidebar page={page} user={user} onLogout={logout} unread={al.unread} />
      <MobileNav page={page} user={user} onLogout={logout} unread={al.unread} />
      <Toasts toasts={al.toasts} dismiss={al.dismiss} />
      <main className="content">
        {page === "charts" && <Terminal symbols={symbols} quotes={quotes} ai={ai} admin={user.role === "admin"} />}
        {page === "admin" && user.role === "admin" && <Members me={user} />}
        {page === "backtest" && <BacktestPage id={sub} symbols={symbols} />}
        {page === "chart-lab" && <ChartLab symbols={symbols} />}
        {page === "portfolio" && (
          <Soon crumb="Portfolio" title="Portfolio" intro="Your strategies side by side — each market on its own timeframe and rules, combined into one portfolio."
            plan={["Portfolio mode: the markets/timeframes that survived validation, bundled", "Equity curve, drawdown, best and worst month", "Live tracking month by month"]} />
        )}
        {page === "automation" && <Automation user={user} />}
        {page === "lab" && user.role === "admin" && <AILab sub={sub} />}
        {page === "journal" && (
          <Soon crumb="Journal" title="Journal" intro="Your trade history synced from your broker, with statistics at a glance."
            plan={["Read-only sync from cTrader", "Win rate, R multiples, best sessions and markets", "Notes and screenshots per trade"]} />
        )}
        {page === "alerts" && <AlertsPage symbols={symbols} quotes={quotes} feed={al.feed} markSeen={al.markSeen} reload={al.reload} admin={user.role === "admin"} />}
        {page === "news" && (
          <Soon crumb="News" title="News" intro="Economic calendar and headlines."
            plan={["High-impact events per currency with times in New York", "Warnings on the chart before news"]} />
        )}
      </main>
    </div>
  );
}
