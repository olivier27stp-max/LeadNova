import cron from "node-cron";
import { processScheduledEmails } from "./process-scheduled-emails";
import { processAutoFollowUps } from "./process-scheduled-emails";
import { pollAllInboxes } from "./imap-poller";
import { processSlackQueue } from "./slack-notifications";
import { QUEBEC_TZ } from "./quebec-time";
import { advanceRamps } from "./sending-ramp-server";
import { kickWorker } from "./enrichment-queue";
import { kickDiscoveryWorker } from "./discovery-queue";

// Toutes les tâches suivent l'heure du Québec (le serveur Railway tourne en UTC)
const CRON_OPTIONS = { timezone: QUEBEC_TZ };

const globalForCron = globalThis as unknown as { _cronStarted?: boolean };

export function startScheduler() {
  if (globalForCron._cronStarted) return;
  globalForCron._cronStarted = true;

  // Enrichissement (file persistante en base) — reprise au démarrage (après un déploiement), puis chaque minute
  setTimeout(() => kickWorker(), 20_000);
  cron.schedule("* * * * *", () => kickWorker(), CRON_OPTIONS);

  // Découverte (file persistante en base) — reprise au démarrage, puis chaque minute
  setTimeout(() => kickDiscoveryWorker(), 25_000);
  cron.schedule("* * * * *", () => kickDiscoveryWorker(), CRON_OPTIONS);

  // Scheduled emails — every minute
  cron.schedule("* * * * *", async () => {
    try {
      const result = await processScheduledEmails();
      if (result.processed > 0) {
        console.log(`[scheduler] ${result.processed} email(s) planifié(s) envoyé(s)`);
      }
    } catch (err) {
      console.error("[scheduler] Erreur emails planifiés:", err);
    }
  }, CRON_OPTIONS);

  // Auto follow-ups — every 2 hours at :30
  cron.schedule("30 */2 * * *", async () => {
    try {
      const result = await processAutoFollowUps();
      if (result.sent > 0) {
        console.log(`[scheduler] ${result.sent} relance(s) auto envoyée(s)`);
      }
      if (result.errors.length > 0) {
        console.warn(`[scheduler] Erreurs relances:`, result.errors);
      }
    } catch (err) {
      console.error("[scheduler] Erreur relances auto:", err);
    }
  }, CRON_OPTIONS);

  // Réponses et rebonds : IMAP de chaque boîte d'envoi — toutes les 5 minutes
  cron.schedule("*/5 * * * *", async () => {
    try {
      const result = await pollAllInboxes();
      if (result.replies > 0 || result.bounces > 0) {
        console.log(`[scheduler] IMAP: ${result.replies} réponse(s), ${result.bounces} rebond(s)`);
      }
      if (result.errors.length > 0) console.warn("[scheduler] IMAP, boîtes en erreur :", result.errors);
    } catch (err) {
      console.error("[scheduler] Erreur IMAP polling:", err);
    }
  }, CRON_OPTIONS);

  // Notifications Slack en file — chaque minute, hors de la sync IMAP (une erreur n'y remonte jamais)
  cron.schedule("* * * * *", async () => {
    try {
      const result = await processSlackQueue();
      if (result.sent > 0 || result.failed > 0) {
        console.log(`[scheduler] Slack : ${result.sent} envoyée(s), ${result.failed} échec(s)`);
      }
    } catch (err) {
      console.error("[scheduler] Erreur notifications Slack:", err instanceof Error ? err.message : err);
    }
  }, CRON_OPTIONS);

  // Montée progressive : paliers des boîtes (une fois par jour du Québec ; la tâche horaire rattrape un redémarrage)
  const runRamps = async () => {
    try {
      await advanceRamps();
    } catch (err) {
      console.error("[scheduler] Erreur paliers d'envoi:", err instanceof Error ? err.message : err);
    }
  };
  cron.schedule("3 * * * *", runRamps, CRON_OPTIONS);
  void runRamps();

  console.log("[scheduler] Démarré — emails (1min) + relances (2h) + IMAP (5min) + Slack (1min)");
}
