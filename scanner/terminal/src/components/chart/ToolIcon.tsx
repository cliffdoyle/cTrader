import type { Tool } from "./drawings";

const P = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

export function ToolIcon({ tool, size = 18 }: { tool: Tool | "magnet" | "trash" | "eye"; size?: number }) {
  const s = { width: size, height: size, viewBox: "0 0 24 24" };
  switch (tool) {
    case "cursor":
      return <svg {...s}><path {...P} d="M5 3l13 7-6 1.6L9.5 18z" /></svg>;
    case "trend":
      return <svg {...s}><path {...P} d="M5 19L19 5" /><circle {...P} cx="5" cy="19" r="2" /><circle {...P} cx="19" cy="5" r="2" /></svg>;
    case "ray":
      return <svg {...s}><path {...P} d="M5 17L21 7" /><circle {...P} cx="5" cy="17" r="2" /><path {...P} d="M17 6l4 1-1.5 4" /></svg>;
    case "hline":
      return <svg {...s}><path {...P} d="M2 12h20" /><circle {...P} cx="12" cy="12" r="2" /></svg>;
    case "hray":
      return <svg {...s}><path {...P} d="M6 12h16" /><circle {...P} cx="5" cy="12" r="2" /></svg>;
    case "vline":
      return <svg {...s}><path {...P} d="M12 2v20" /><circle {...P} cx="12" cy="12" r="2" /></svg>;
    case "rect":
      return <svg {...s}><rect {...P} x="4" y="6" width="16" height="12" rx="1.5" /></svg>;
    case "fib":
      return <svg {...s}><path {...P} d="M3 5h18M3 10h18M3 14h18M3 19h18" /><path {...P} strokeDasharray="2 2" d="M5 19L19 5" /></svg>;
    case "long":
      return <svg {...s}><rect {...P} x="4" y="4" width="16" height="9" rx="1" stroke="var(--up)" /><rect {...P} x="4" y="13" width="16" height="7" rx="1" stroke="var(--down)" /></svg>;
    case "short":
      return <svg {...s}><rect {...P} x="4" y="4" width="16" height="7" rx="1" stroke="var(--down)" /><rect {...P} x="4" y="11" width="16" height="9" rx="1" stroke="var(--up)" /></svg>;
    case "text":
      return <svg {...s}><path {...P} d="M5 6h14M12 6v13M9 19h6" /></svg>;
    case "measure":
      return <svg {...s}><path {...P} d="M4 20L20 4M7 17l2 2M10 14l2 2M13 11l2 2M16 8l2 2" /></svg>;
    case "magnet":
      return <svg {...s}><path {...P} d="M6 3v8a6 6 0 0012 0V3M6 7h4M14 7h4" /></svg>;
    case "trash":
      return <svg {...s}><path {...P} d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></svg>;
    case "eye":
      return <svg {...s}><path {...P} d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" /><circle {...P} cx="12" cy="12" r="3" /></svg>;
  }
}
