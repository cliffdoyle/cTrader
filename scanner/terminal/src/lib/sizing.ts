import type { Quote, SymbolInfo } from "../types";

const PEGGED: Record<string, number> = { HKD: 7.8 }; // USD/HKD is pegged (no HKD pair in the market list)

/** Value of 1 unit of `ccy` in USD from the live quotes (null when no conversion pair is available). */
export function toUsd(ccy: string | undefined, quotes: Record<string, Quote>): number | null {
  if (!ccy || ccy === "USD") return 1;
  const direct = quotes[`${ccy}USD`]?.bid;
  if (direct) return direct;
  const inverse = quotes[`USD${ccy}`]?.bid;
  if (inverse) return 1 / inverse;
  if (PEGGED[ccy]) return 1 / PEGGED[ccy];
  return null;
}

export type SizeResult = {
  ok: boolean;
  reason?: string;
  lots: number;
  rawLots: number;
  units: number;
  riskUsd: number;
  actualRiskUsd: number;
  stopDist: number;
  stopUnits: number;
  pipValueLot: number;
  rewardUsd: number | null;
  rr: number | null;
};

/** Position size for a fixed USD risk: lots = risk / (stop distance × units per lot × quote→USD). */
export function positionSize(
  s: SymbolInfo, quotes: Record<string, Quote>, riskUsd: number, entry: number, stop: number, target?: number | null,
  manualUsdPerPointLot?: number | null,
): SizeResult {
  const empty = { lots: 0, rawLots: 0, units: 0, riskUsd, actualRiskUsd: 0, stopDist: 0, stopUnits: 0, pipValueLot: 0, rewardUsd: null, rr: null };
  const stopDist = Math.abs(entry - stop);
  if (!(riskUsd > 0) || !(stopDist > 0)) return { ok: false, reason: "Enter a risk amount and different entry/stop prices", ...empty };
  const conv = toUsd(s.spec.quote, quotes);
  const perPointLot = manualUsdPerPointLot || (conv !== null ? s.spec.lot_units * conv : null);
  if (!perPointLot) return { ok: false, reason: `No ${s.spec.quote}→USD rate available; enter the value per point manually`, ...empty };
  const rawLots = riskUsd / (stopDist * perPointLot);
  const step = s.spec.step_lots || 0.01;
  const lots = Math.floor(rawLots / step + 1e-9) * step;
  const actual = lots * stopDist * perPointLot;
  const reward = target ? Math.abs(target - entry) * lots * perPointLot : null;
  return {
    ok: true,
    lots: +lots.toFixed(4),
    rawLots,
    units: lots * s.spec.lot_units,
    riskUsd,
    actualRiskUsd: actual,
    stopDist,
    stopUnits: s.unit === "pips" ? stopDist / s.pip : stopDist,
    pipValueLot: s.unit === "pips" ? s.pip * perPointLot : perPointLot,
    rewardUsd: reward,
    rr: target ? Math.abs(target - entry) / stopDist : null,
    reason: lots < (s.spec.min_lots || 0) ? `Below the minimum size (${s.spec.min_lots} lots): risk would be higher than planned` : undefined,
  };
}
