// Limite de prospection d'une boîte d'envoi — module pur (serveur et interface).

/** ACTIVE = limite/jour ; WARMING = min(warmupProspectLimit, limite/jour), 0 = aucune campagne ; PAUSED = 0. */
export function effectiveProspectLimit(a: { status: string; dailyLimit: number; warmupProspectLimit?: number | null }): number {
  if (a.status === "WARMING") return Math.max(0, Math.min(a.warmupProspectLimit ?? 5, a.dailyLimit));
  if (a.status === "ACTIVE") return a.dailyLimit;
  return 0;
}
