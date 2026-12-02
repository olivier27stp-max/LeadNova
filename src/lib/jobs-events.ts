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
