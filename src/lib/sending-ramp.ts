// Montée progressive du volume d'envoi — module pur (serveur et interface).
// Paliers par boîte, 7 jours (date du Québec) chacun, à partir du premier envoi de campagne :
//   palier 1 = 5 / jour, 2 = 10, 3 = 15, 4 = 20 (plafond).
import { quebecDateString } from "./quebec-time";

export const RAMP_TIERS = [5, 10, 15, 20] as const;
export const RAMP_MAX_LEVEL = RAMP_TIERS.length;
export const RAMP_DAYS_PER_LEVEL = 7;

/** Limite par jour d'un palier (1..4). */
export function tierLimit(level: number | null | undefined): number {
  const l = Math.min(Math.max(Math.round(level || 1), 1), RAMP_MAX_LEVEL);
  return RAMP_TIERS[l - 1];
}

// ─── Garde-fous (7 derniers jours de la boîte) ───────────

export interface BoxStats {
  sent: number;
  bounces: number;
  /** Désabonnements par le lien ou List-Unsubscribe en un clic (pas les réponses « non merci ») */
  linkUnsubscribes: number;
  complaints: number;
}

export const GUARDRAILS = {
  bounceRate: 0.05,
  bounceMinSent: 20,
  unsubscribeRate: 0.02,
  unsubscribeMinCount: 2,
  complaintMin: 1,
};

const pct = (n: number, d: number) => `${((n / Math.max(d, 1)) * 100).toFixed(1).replace(".", ",")} %`;

/** Raison du blocage, ou null si la boîte est saine. */
export function guardrailReason(s: BoxStats): string | null {
  if (s.complaints >= GUARDRAILS.complaintMin) return `plainte pour pourriel (${s.complaints})`;
  if (s.sent >= GUARDRAILS.bounceMinSent && s.bounces / s.sent > GUARDRAILS.bounceRate) {
    return `taux de rebond ${pct(s.bounces, s.sent)} (${s.bounces}/${s.sent})`;
  }
  if (s.linkUnsubscribes >= GUARDRAILS.unsubscribeMinCount && s.linkUnsubscribes / Math.max(s.sent, 1) > GUARDRAILS.unsubscribeRate) {
    return `désabonnements ${pct(s.linkUnsubscribes, s.sent)} (${s.linkUnsubscribes}/${s.sent})`;
  }
  return null;
}

// ─── Pause des Fêtes (Paramètres → Automatisation) ───────

export interface HolidayPause {
  enabled?: boolean;
  /** JJ/MM, inclusivement (date du Québec) */
  from?: string;
  to?: string;
}

export const DEFAULT_HOLIDAY_PAUSE: Required<HolidayPause> = { enabled: true, from: "22/12", to: "04/01" };

/** « 22/12 » → 1222 (MMJJ) ; invalide → null */
function dayMonthKey(s?: string): number | null {
  const m = /^\s*(\d{1,2})\s*\/\s*(\d{1,2})\s*$/.exec(s || "");
  if (!m) return null;
  const d = parseInt(m[1], 10), mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return mo * 100 + d;
}

/** Vrai si la date du Québec `ymd` (YYYY-MM-DD) tombe dans la pause des Fêtes (bornes incluses, passage d'année géré). */
export function isHolidayDate(cfg: HolidayPause | null | undefined, ymd: string): boolean {
  const c = { ...DEFAULT_HOLIDAY_PAUSE, ...(cfg || {}) };
  if (!c.enabled) return false;
  const from = dayMonthKey(c.from), to = dayMonthKey(c.to);
  if (from === null || to === null) return false;
  const [, mm, dd] = ymd.split("-").map((x) => parseInt(x, 10));
  const k = mm * 100 + dd;
  return from <= to ? k >= from && k <= to : k >= from || k <= to;
}

export function isHolidayPause(cfg: HolidayPause | null | undefined, now: Date = new Date()): boolean {
  return isHolidayDate(cfg, quebecDateString(now));
}

// ─── Dates (jours de calendrier du Québec) ───────────────

export function addDays(ymd: string, n: number): string {
  const t = Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86_400_000);
}

/** Jours qui comptent entre deux dates (exclusif → inclusif), sans les jours de pause des Fêtes. */
export function countedDaysBetween(fromYmd: string, toYmd: string, holiday?: HolidayPause | null): number {
  let n = 0;
  for (let d = addDays(fromYmd, 1); d <= toYmd; d = addDays(d, 1)) if (!isHolidayDate(holiday, d)) n++;
  return n;
}

// ─── État affiché ────────────────────────────────────────

export interface RampBox {
  status: string;
  rampEnabled?: boolean | null;
  rampLevel?: number | null;
  rampDaysAtLevel?: number | null;
  rampStartedAt?: string | Date | null;
  rampBlockedReason?: string | null;
}

/**
 * Date (YYYY-MM-DD) du prochain palier si tout va bien, ou null (plafond atteint, montée manuelle, en pause,
 * pas encore commencée). Les jours de pause des Fêtes ne comptent pas.
 */
export function nextTierDate(b: RampBox, today: string, holiday?: HolidayPause | null): string | null {
  if (b.rampEnabled === false || b.status === "PAUSED" || !b.rampStartedAt) return null;
  const level = b.rampLevel || 1;
  if (level >= RAMP_MAX_LEVEL) return null;
  let remaining = RAMP_DAYS_PER_LEVEL + 1 - (b.rampDaysAtLevel || 1); // jour 8 = nouveau palier
  let d = today;
  while (remaining > 0) {
    d = addDays(d, 1);
    if (!isHolidayDate(holiday, d)) remaining--;
  }
  return d;
}

/** « 2026-12-07 » → « 07/12 » */
export function formatDayMonth(ymd: string): string {
  const [, mm, dd] = ymd.split("-");
  return `${dd}/${mm}`;
}
