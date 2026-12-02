// Signal navigateur « une tâche de fond (découverte, enrichissement) vient de changer » :
// le panneau de progression (src/components/GlobalJobsDock.tsx) relit le serveur tout de suite
// au lieu d'attendre sa prochaine vérification.
export const JOBS_CHANGED_EVENT = "leadnova:jobs-changed";

export interface JobsChangedDetail {
  /** Une découverte est demandée (requête de lancement en cours) : afficher « démarrage » sans attendre. */
  discoveryStarting?: boolean;
}

export function notifyJobsChanged(detail: JobsChangedDetail = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<JobsChangedDetail>(JOBS_CHANGED_EVENT, { detail }));
}

// Le panneau de progression lit la découverte sur le serveur (2 s en cours, 10 s sinon) et partage ce qu'il voit :
// /prospects démarre son propre suivi (bandeau « Voir en direct ») même pour une découverte lancée ailleurs,
// sans requête de plus.
export const DISCOVERY_SEEN_EVENT = "leadnova:discovery-seen";
// Clic sur la découverte dans le panneau, depuis /prospects : afficher la liste en direct de ce lot.
export const DISCOVERY_LIVE_EVENT = "leadnova:discovery-live";

export interface DiscoverySeenDetail {
  status: "idle" | "running" | "done" | "cancelled" | "error";
  batchId?: string;
}

export function announceDiscovery(detail: DiscoverySeenDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<DiscoverySeenDetail>(DISCOVERY_SEEN_EVENT, { detail }));
}

export function requestDiscoveryLive(batchId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<{ batchId: string }>(DISCOVERY_LIVE_EVENT, { detail: { batchId } }));
}
