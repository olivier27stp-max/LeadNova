// Filtres du tableau de bord (période + campagnes) : lecture/écriture de l'URL et bornes de la période.
// Sans dépendance serveur : utilisé par la page et par l'API.
import { quebecDateString, quebecMidnight, shiftDateString } from "@/lib/quebec-time";

export const PERIODS = ["today", "7", "30", "90", "all", "custom"] as const;
export type PeriodKey = (typeof PERIODS)[number];
export const DEFAULT_PERIOD: PeriodKey = "30";

/** Au-dessus de ce taux de rebond, la carte et la boîte d'envoi passent au rouge */
export const BOUNCE_ALERT_RATE = 0.03;

export interface DashboardFilters {
  period: PeriodKey;
  /** Plage personnalisée (YYYY-MM-DD, heure de Montréal), bornes incluses */
  from: string | null;
  to: string | null;
  /** Vide = toutes les campagnes */
  campaignIds: string[];
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string | null): v is string => !!v && DAY_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** Lit les filtres de l'URL (?period=…&from=…&to=…&campaigns=id1,id2). Valeur invalide → valeur par défaut. */
export function parseDashboardFilters(params: URLSearchParams, now: Date = new Date()): DashboardFilters {
  const raw = params.get("period");
  let period: PeriodKey = (PERIODS as readonly string[]).includes(raw ?? "") ? (raw as PeriodKey) : DEFAULT_PERIOD;
  let from: string | null = null;
  let to: string | null = null;
  if (period === "custom") {
    const f = params.get("from");
    const t = params.get("to");
    if (isDay(f)) {
      from = f;
      to = isDay(t) ? t : quebecDateString(now);
      if (to < from) [from, to] = [to, from];
    } else {
      period = DEFAULT_PERIOD;
    }
  }
  const campaignIds = [...new Set((params.get("campaigns") ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  return { period, from, to, campaignIds };
}

/** Filtres → paramètres d'URL (la période par défaut et « toutes les campagnes » sont omises) */
export function dashboardFiltersToParams(f: DashboardFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.period !== DEFAULT_PERIOD) p.set("period", f.period);
  if (f.period === "custom" && f.from) {
    p.set("from", f.from);
    if (f.to) p.set("to", f.to);
  }
  if (f.campaignIds.length) p.set("campaigns", f.campaignIds.join(","));
  return p;
}

export interface PeriodRange {
  /** Début inclus (minuit à Montréal) ; null = depuis toujours */
  since: Date | null;
  /** Fin exclue (minuit à Montréal le lendemain du dernier jour) ; null = jusqu'à maintenant */
  until: Date | null;
}

/**
 * Bornes de la période, en heure de Montréal (America/Toronto) :
 * « Aujourd'hui » = depuis minuit ; « 7 jours » = aujourd'hui et les 6 jours précédents ; etc.
 */
export function resolvePeriod(f: Pick<DashboardFilters, "period" | "from" | "to">, now: Date = new Date()): PeriodRange {
  const today = quebecDateString(now);
  switch (f.period) {
    case "today":
      return { since: quebecMidnight(today), until: null };
    case "7":
    case "30":
    case "90":
      return { since: quebecMidnight(shiftDateString(today, -(Number(f.period) - 1))), until: null };
    case "custom":
      if (f.from && f.to) return { since: quebecMidnight(f.from), until: quebecMidnight(shiftDateString(f.to, 1)) };
      return { since: null, until: null };
    default:
      return { since: null, until: null };
  }
}

/** Vrai si la date tombe dans la période */
export function inPeriod(d: Date | string | null | undefined, r: PeriodRange): boolean {
  if (!d) return false;
  const t = new Date(d).getTime();
  return (!r.since || t >= r.since.getTime()) && (!r.until || t < r.until.getTime());
}

/** a ÷ b, ou null quand b = 0 (affiché « — ») */
export function ratio(a: number, b: number): number | null {
  return b > 0 ? a / b : null;
}

/** Taux → « 12,3 % » ; null → « — » (jamais de division par zéro affichée) */
export function formatRate(r: number | null | undefined, locale: "fr" | "en" = "fr"): string {
  if (r == null || !Number.isFinite(r)) return "—";
  const n = new Intl.NumberFormat(locale === "en" ? "en-CA" : "fr-CA", { maximumFractionDigits: 1, minimumFractionDigits: 0 }).format(r * 100);
  return locale === "en" ? `${n}%` : `${n} %`;
}

/** Nombre décimal (courriels par rendez-vous) ; null → « — » */
export function formatRatio(r: number | null | undefined, locale: "fr" | "en" = "fr"): string {
  if (r == null || !Number.isFinite(r)) return "—";
  return new Intl.NumberFormat(locale === "en" ? "en-CA" : "fr-CA", { maximumFractionDigits: 1 }).format(r);
}
