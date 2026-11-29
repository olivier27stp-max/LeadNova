// Limite de prospection d'une boîte d'envoi — module pur (serveur et interface).
import { tierLimit } from "./sending-ramp";

/**
 * Un seul chiffre décide :
 *  - en pause → 0 ;
 *  - montée automatique (par défaut) → palier actuel (5 / 10 / 15 / 20), préchauffage ou active ;
 *  - montée automatique désactivée → limite fixe choisie à la main (dailyLimit, 0 = aucune campagne).
 */
export function effectiveProspectLimit(a: { status: string; dailyLimit: number; rampEnabled?: boolean | null; rampLevel?: number | null }): number {
  if (a.status !== "ACTIVE" && a.status !== "WARMING") return 0;
  if (a.rampEnabled === false) return Math.max(0, a.dailyLimit);
  return tierLimit(a.rampLevel);
}
