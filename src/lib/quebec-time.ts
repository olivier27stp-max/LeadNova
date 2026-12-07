// Heure locale du Québec pour les envois (le serveur Railway tourne en UTC).
export const QUEBEC_TZ = "America/Toronto";

/** Date locale du Québec au format YYYY-MM-DD. */
export function quebecDateString(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: QUEBEC_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Instant correspondant à minuit (heure du Québec) aujourd'hui. */
export function startOfQuebecDay(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: QUEBEC_TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value || "0", 10);
  const elapsedMs = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - elapsedMs);
}

/** Vrai si on est samedi ou dimanche au Québec. */
export function isQuebecWeekend(now: Date = new Date()): boolean {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: QUEBEC_TZ, weekday: "short" }).format(now);
  return day === "Sat" || day === "Sun";
}

/**
 * Jour de préchauffage (1 = jour du début), en jours de calendrier du Québec.
 * Seul compteur de jours : ne dépend ni de l'heure UTC ni du nombre de passages d'une tâche.
 */
export function quebecWarmupDay(startedAt: Date | string | null | undefined, now: Date = new Date()): number {
  if (!startedAt) return 0;
  const toDay = (d: Date) => Date.parse(`${quebecDateString(d)}T00:00:00Z`);
  const diff = Math.round((toDay(now) - toDay(new Date(startedAt))) / 86_400_000);
  return Math.max(diff, 0) + 1;
}

/** Décalage (ms) de l'heure du Québec par rapport à UTC à cet instant (négatif : -4 h ou -5 h). */
function quebecOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: QUEBEC_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value || "0", 10);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - (at.getTime() - at.getMilliseconds());
}

/** Instant de minuit (heure du Québec) au jour donné (YYYY-MM-DD), heure d'été comprise. */
export function quebecMidnight(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  // Deux passes : le décalage peut changer entre minuit UTC et minuit au Québec (passage à l'heure d'été)
  const first = guess - quebecOffsetMs(new Date(guess));
  return new Date(guess - quebecOffsetMs(new Date(first)));
}

/** Jour (YYYY-MM-DD) décalé de n jours de calendrier. */
export function shiftDateString(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
