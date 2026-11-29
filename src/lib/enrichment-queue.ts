// File d'enrichissement PERSISTANTE (tables enrichment_jobs / enrichment_job_items).
//
// Pourquoi : l'ancien enrichissement tournait dans la mémoire du serveur (promesse lancée « dans le vide »
// + avancement en mémoire). Chaque redémarrage ou déploiement le tuait sans bruit, au milieu de la liste.
//
// Maintenant :
//  - chaque prospect à enrichir est une ligne en base (PENDING → RUNNING → ENRICHED | NO_DATA | FAILED | CANCELLED) ;
//  - un travailleur (plusieurs prospects en parallèle, ENRICH_CONCURRENCY, défaut 3) les prend un par un avec un BAIL
//    (lockedUntil) : si le serveur s'arrête en plein travail, le prospect est repris automatiquement à l'expiration du bail ;
//  - le planificateur relance le travailleur chaque minute : après un déploiement, l'enrichissement REPREND tout seul ;
//  - erreurs passagères (réseau, base, délai) : nouvel essai différé, jusqu'à 3 tentatives ; jamais de blocage de la file ;
//  - l'avancement est lu en base : il survit aux changements de page, aux rechargements et aux redémarrages ;
//  - « Arrêter » est enregistré en base (CANCELLING) et respecté par tous les travailleurs.
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { untilCancelled, CancelledError } from "@/lib/cancellable";

export type EnrichKind = "enrich" | "deep";
export type ItemOutcome = "ENRICHED" | "NO_DATA" | "FAILED";
export type EnrichProcessor = (kind: EnrichKind, prospectId: string) => Promise<ItemOutcome>;

const FINAL = ["ENRICHED", "NO_DATA", "FAILED", "CANCELLED"];
export const MAX_ATTEMPTS = 3;
/** Bail d'un prospect en cours : plus long que le pire cas (approfondissement : annuaires + 90 s). */
export const LEASE_MS = 4 * 60_000;
/** Une fiche terminée reste affichée (« terminé ») ce temps-là, puis l'avancement redevient « idle ». */
const SHOW_FINISHED_MS = 15 * 60_000;

export function concurrency(): number {
  const n = parseInt(process.env.ENRICH_CONCURRENCY || "3", 10);
  return Math.min(Math.max(Number.isFinite(n) ? n : 3, 1), 6);
}

// ─── État du processus (un seul travailleur par serveur) ───
interface WorkerState {
  running: boolean;
  cancelled: Set<string>;
  processor: EnrichProcessor | null;
}
const G = globalThis as unknown as { __enrichQueue?: WorkerState };
function state(): WorkerState {
  return (G.__enrichQueue ??= { running: false, cancelled: new Set(), processor: null });
}

async function defaultProcessor(kind: EnrichKind, prospectId: string): Promise<ItemOutcome> {
  const { enrichOne, deepEnrichOne } = await import("@/lib/enrichment");
  if (kind === "deep") {
    await prisma.prospect.update({ where: { id: prospectId }, data: { emailEnrichmentAttempts: { increment: 1 } } });
    return deepEnrichOne(prospectId);
  }
  return enrichOne(prospectId);
}

/** Tests : remplace le travail réel par une fonction simulée (null = travail réel). */
export function setEnrichmentProcessor(p: EnrichProcessor | null) {
  state().processor = p;
}

// ─── Mise en file ───

export class EnrichConflictError extends Error {}

/**
 * Ajoute des prospects à enrichir. S'il y a déjà un enrichissement du même type en cours, les prospects
 * s'y AJOUTENT (plus d'erreur « déjà en cours ») ; un prospect déjà dans la file n'est pas doublé.
 */
export async function enqueueEnrichment(o: { workspaceId: string; prospectIds: string[]; kind?: EnrichKind; start?: boolean }) {
  const kind = o.kind ?? "enrich";
  const unique = [...new Set(o.prospectIds.filter((x) => typeof x === "string" && x))];
  if (unique.length === 0) return { jobId: null, added: 0, total: 0, appended: false };

  // Seulement les prospects de cet espace de travail, non archivés
  const owned = await prisma.prospect.findMany({
    where: { id: { in: unique }, workspaceId: o.workspaceId, archivedAt: null },
    select: { id: true },
  });
  const ids = owned.map((p) => p.id);
  if (ids.length === 0) return { jobId: null, added: 0, total: 0, appended: false };

  const active = await prisma.enrichmentJob.findFirst({
    where: { workspaceId: o.workspaceId, status: "RUNNING" },
    orderBy: { createdAt: "desc" },
  });
  if (active && active.kind !== kind) {
    throw new EnrichConflictError(
      active.kind === "deep"
        ? "Un approfondissement est en cours : attends la fin ou arrête-le avant de lancer un enrichissement."
        : "Un enrichissement est en cours : attends la fin ou arrête-le avant de lancer un approfondissement."
    );
  }

  let jobId: string;
  let added = 0;
  if (active) {
    jobId = active.id;
    const existing = await prisma.enrichmentJobItem.findMany({
      where: { jobId, prospectId: { in: ids } },
      select: { prospectId: true, status: true },
    });
    const have = new Map(existing.map((e) => [e.prospectId, e.status]));
    const fresh = ids.filter((id) => !have.has(id));
    if (fresh.length) {
      await prisma.enrichmentJobItem.createMany({
        data: fresh.map((prospectId) => ({ jobId, workspaceId: o.workspaceId, prospectId })),
        skipDuplicates: true,
      });
    }
    // Déjà traité dans ce travail : on le refait
    const redo = ids.filter((id) => FINAL.includes(have.get(id) ?? ""));
    if (redo.length) {
      await prisma.enrichmentJobItem.updateMany({
        where: { jobId, prospectId: { in: redo } },
        data: { status: "PENDING", attempts: 0, error: null, availableAt: new Date(), lockedUntil: null, finishedAt: null },
      });
    }
    added = fresh.length + redo.length;
    if (added) {
      // Terminé entre-temps par une autre boucle ou un autre serveur : rouvert, les prospects ajoutés ne restent pas en plan
      await prisma.enrichmentJob.updateMany({ where: { id: jobId, status: "DONE" }, data: { status: "RUNNING", finishedAt: null } });
      // Arrêté entre-temps : l'ajout est annulé lui aussi (jamais « en attente » dans un travail arrêté)
      await prisma.enrichmentJobItem.updateMany({
        where: { jobId, prospectId: { in: [...fresh, ...redo] }, status: "PENDING", job: { status: "CANCELLED" } },
        data: { status: "CANCELLED", finishedAt: new Date() },
      });
    }
  } else {
    const job = await prisma.enrichmentJob.create({ data: { workspaceId: o.workspaceId, kind, status: "RUNNING" } });
    jobId = job.id;
    await prisma.enrichmentJobItem.createMany({
      data: ids.map((prospectId) => ({ jobId, workspaceId: o.workspaceId, prospectId })),
      skipDuplicates: true,
    });
    added = ids.length;
  }

  const total = await prisma.enrichmentJobItem.count({ where: { jobId } });
  await logActivity({
    action: kind === "deep" ? "deep_enrich_started" : "enrichment_started",
    type: "info",
    title: kind === "deep" ? `Approfondissement lancé (${added} prospect${added > 1 ? "s" : ""})` : `Enrichissement lancé (${added} prospect${added > 1 ? "s" : ""})`,
    details: active ? `Ajoutés à l'enrichissement en cours (${total} au total)` : undefined,
    workspaceId: o.workspaceId,
    metadata: { jobId, added, total, appended: !!active },
  });

  if (o.start !== false) kickWorker();
  return { jobId, added, total, appended: !!active };
}

// ─── Arrêt ───

export async function cancelEnrichment(workspaceId: string): Promise<boolean> {
  const job = await prisma.enrichmentJob.findFirst({ where: { workspaceId, status: "RUNNING" }, orderBy: { createdAt: "desc" } });
  if (!job) return false;
  await prisma.enrichmentJob.update({ where: { id: job.id }, data: { status: "CANCELLING" } });
  state().cancelled.add(job.id);
  await prisma.enrichmentJobItem.updateMany({
    where: { jobId: job.id, status: "PENDING" },
    data: { status: "CANCELLED", finishedAt: new Date() },
  });
  await finalizeJob(job.id);
  return true;
}

// ─── Avancement (lu en base) ───

export interface QueueProgress {
  status: "idle" | "running" | "done" | "cancelled";
  kind?: EnrichKind;
  target: number;
  enriched: number;
  noData: number;
  failed: number;
  pending: number;
  currentProspect: string;
  startedAt: number;
}

export async function getEnrichmentProgress(workspaceId: string, now: Date = new Date()): Promise<QueueProgress> {
  const job = await prisma.enrichmentJob.findFirst({ where: { workspaceId }, orderBy: { createdAt: "desc" } });
  const idle: QueueProgress = { status: "idle", target: 0, enriched: 0, noData: 0, failed: 0, pending: 0, currentProspect: "", startedAt: 0 };
  if (!job) return idle;
  const finished = job.status === "DONE" || job.status === "CANCELLED";
  if (finished && job.finishedAt && now.getTime() - new Date(job.finishedAt).getTime() > SHOW_FINISHED_MS) return idle;

  const count = (status: string) => prisma.enrichmentJobItem.count({ where: { jobId: job.id, status } });
  const enriched = await count("ENRICHED");
  const noData = await count("NO_DATA");
  const failed = await count("FAILED");
  const pending = await count("PENDING");
  const running = await count("RUNNING");
  const cancelled = await count("CANCELLED");
  return {
    status: job.status === "DONE" ? "done" : job.status === "CANCELLED" ? "cancelled" : "running",
    kind: job.kind as EnrichKind,
    target: enriched + noData + failed + pending + running + cancelled,
    enriched, noData, failed,
    pending: pending + running,
    currentProspect: finished ? "" : job.current ?? "",
    startedAt: new Date(job.createdAt).getTime(),
  };
}

// ─── Travailleur ───

/** Lance le travailleur s'il ne tourne pas déjà (sans attendre). Appelé à la mise en file et chaque minute. */
export function kickWorker(): void {
  const s = state();
  if (s.running) return;
  s.running = true;
  runWorker()
    .catch((err) => console.error("[enrich-queue] travailleur arrêté sur une erreur (relancé à la prochaine minute) :", err instanceof Error ? err.message : err))
    .finally(() => { s.running = false; });
}

/** Une passe complète : reprise des prospects abandonnés, puis N boucles en parallèle jusqu'à vider la file. */
export async function runWorker(opts: { now?: () => Date } = {}): Promise<void> {
  const now = opts.now ?? (() => new Date());
  await recoverStaleItems(now());
  const loops: Promise<void>[] = [];
  for (let i = 0; i < concurrency(); i++) loops.push(workerLoop(now));
  // « Arrêter » cliqué sur un autre serveur : relu en base toutes les 5 s (une seule lecture à la fois), sinon le
  // prospect en cours ici continuait jusqu'au bout
  let reading = false;
  const watch = setInterval(() => {
    if (reading) return;
    reading = true;
    prisma.enrichmentJob.findMany({ where: { status: "CANCELLING" }, select: { id: true } })
      .then((rows) => { for (const r of rows) state().cancelled.add(r.id); })
      .catch(() => { /* relu au prochain tour */ })
      .finally(() => { reading = false; });
  }, 5000);
  // Chaque boucle fait ses requêtes à la base l'une après l'autre ; seules les boucles tournent en parallèle
  // (l'essentiel du temps est passé à attendre les sites web, pas la base).
  try {
    for (const l of loops) await l;
  } finally {
    clearInterval(watch);
  }
  await finalizeAll();
}

async function workerLoop(now: () => Date): Promise<void> {
  for (;;) {
    const item = await claimNext(now());
    if (!item) return;
    await processItem(item, now);
  }
}

type ClaimedItem = { id: string; jobId: string; workspaceId: string; prospectId: string; attempts: number };

/** Prend le prochain prospect disponible (conditionnel : deux boucles ne prennent jamais le même). */
async function claimNext(at: Date): Promise<ClaimedItem | null> {
  const jobs = await prisma.enrichmentJob.findMany({ where: { status: "RUNNING" }, select: { id: true } });
  if (jobs.length === 0) return null;
  for (let tries = 0; tries < 10; tries++) {
    const cand = await prisma.enrichmentJobItem.findFirst({
      where: { jobId: { in: jobs.map((j) => j.id) }, status: "PENDING", availableAt: { lte: at } },
      orderBy: { availableAt: "asc" },
    });
    if (!cand) return null;
    const attempts = (cand.attempts ?? 0) + 1; // lu avant la mise à jour
    const won = await prisma.enrichmentJobItem.updateMany({
      where: { id: cand.id, status: "PENDING" },
      data: { status: "RUNNING", attempts: { increment: 1 }, lockedUntil: new Date(at.getTime() + LEASE_MS) },
    });
    if (won.count === 1) {
      return { id: cand.id, jobId: cand.jobId, workspaceId: cand.workspaceId, prospectId: cand.prospectId, attempts };
    }
  }
  return null;
}

/** Erreur passagère (réseau, base, délai) : vaut un nouvel essai. */
export function isTransient(msg: string): boolean {
  return /timeout|délai|ECONN|ETIMEDOUT|EAI_AGAIN|socket|fetch failed|network|P1001|P1017|P2024|Can't reach database|Connection terminated|too many clients/i.test(msg);
}

async function processItem(item: ClaimedItem, now: () => Date): Promise<void> {
  const s = state();
  const job = await prisma.enrichmentJob.findUnique({ where: { id: item.jobId }, select: { status: true, kind: true } });
  if (!job || job.status !== "RUNNING") {
    await prisma.enrichmentJobItem.update({ where: { id: item.id }, data: { status: "CANCELLED", lockedUntil: null, finishedAt: now() } });
    await finalizeJob(item.jobId);
    return;
  }
  const prospect = await prisma.prospect.findFirst({
    where: { id: item.prospectId, workspaceId: item.workspaceId },
    select: { companyName: true },
  });
  if (!prospect) {
    await prisma.enrichmentJobItem.update({ where: { id: item.id }, data: { status: "FAILED", error: "Prospect introuvable (supprimé ?)", lockedUntil: null, finishedAt: now() } });
    await finalizeJob(item.jobId);
    return;
  }
  await prisma.enrichmentJob.update({ where: { id: item.jobId }, data: { current: prospect.companyName } });

  const processor = s.processor ?? defaultProcessor;
  try {
    const outcome = await untilCancelled(processor(job.kind as EnrichKind, item.prospectId), () => s.cancelled.has(item.jobId));
    await prisma.enrichmentJobItem.update({
      where: { id: item.id },
      data: { status: outcome, error: null, lockedUntil: null, finishedAt: now() },
    });
  } catch (err) {
    if (err instanceof CancelledError) {
      await prisma.enrichmentJobItem.update({ where: { id: item.id }, data: { status: "CANCELLED", lockedUntil: null, finishedAt: now() } });
    } else {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      // Un délai dépassé : un seul nouvel essai (site très lent) ; autres erreurs passagères : jusqu'à 3 tentatives
      const isTimeout = /timeout|délai/i.test(msg);
      const retry = isTransient(msg) && item.attempts < (isTimeout ? 2 : MAX_ATTEMPTS);
      console.error(`[enrich-queue] ${prospect.companyName} (essai ${item.attempts}) : ${msg}${retry ? " — nouvel essai plus tard" : ""}`);
      await prisma.enrichmentJobItem.update({
        where: { id: item.id },
        data: retry
          ? { status: "PENDING", error: msg, lockedUntil: null, availableAt: new Date(now().getTime() + 30_000 * item.attempts) }
          : { status: "FAILED", error: msg, lockedUntil: null, finishedAt: now() },
      });
    }
  }
  await finalizeJob(item.jobId);
}

/** Prospects « RUNNING » dont le bail a expiré (serveur arrêté, déploiement) : remis dans la file, ou en échec après 3 tentatives. */
export async function recoverStaleItems(at: Date = new Date()): Promise<number> {
  const failed = await prisma.enrichmentJobItem.updateMany({
    where: { status: "RUNNING", lockedUntil: { lt: at }, attempts: { gte: MAX_ATTEMPTS } },
    data: { status: "FAILED", error: "Interrompu plusieurs fois (redémarrages du serveur)", lockedUntil: null, finishedAt: at },
  });
  const resumed = await prisma.enrichmentJobItem.updateMany({
    where: { status: "RUNNING", lockedUntil: { lt: at } },
    data: { status: "PENDING", lockedUntil: null, availableAt: at },
  });
  if (resumed.count || failed.count) console.log(`[enrich-queue] reprise après arrêt : ${resumed.count} prospect(s) remis dans la file, ${failed.count} en échec`);
  return resumed.count;
}

/** Termine le travail s'il ne reste plus rien à faire (et l'inscrit au journal d'activité). */
export async function finalizeJob(jobId: string): Promise<void> {
  const job = await prisma.enrichmentJob.findUnique({ where: { id: jobId } });
  if (!job || (job.status !== "RUNNING" && job.status !== "CANCELLING")) return;

  // « Plus rien à faire » vérifié DANS l'écriture (une seule lecture cohérente) : avant, deux comptages séparés
  // (en attente, puis en cours) manquaient un prospect remis dans la file entre les deux (nouvel essai, reprise)
  // et le travail se terminait en le laissant « en attente » pour toujours
  const cancelled = job.status === "CANCELLING";
  const done = await prisma.enrichmentJob.updateMany({
    where: { id: jobId, status: job.status, items: { none: { status: { in: cancelled ? ["RUNNING"] : ["PENDING", "RUNNING"] } } } },
    data: { status: cancelled ? "CANCELLED" : "DONE", finishedAt: new Date(), current: null },
  });
  if (done.count === 0) return; // encore du travail, ou déjà terminé par une autre boucle
  // Arrêt : un prospect remis dans la file juste avant (nouvel essai) est annulé, jamais « en attente » pour toujours
  if (cancelled) {
    await prisma.enrichmentJobItem.updateMany({ where: { jobId, status: "PENDING" }, data: { status: "CANCELLED", finishedAt: new Date() } });
  }
  state().cancelled.delete(jobId);

  const enriched = await prisma.enrichmentJobItem.count({ where: { jobId, status: "ENRICHED" } });
  const noData = await prisma.enrichmentJobItem.count({ where: { jobId, status: "NO_DATA" } });
  const failed = await prisma.enrichmentJobItem.count({ where: { jobId, status: "FAILED" } });
  const total = await prisma.enrichmentJobItem.count({ where: { jobId } });
  const label = job.kind === "deep" ? "Approfondissement" : "Enrichissement";
  await logActivity({
    action: job.kind === "deep" ? "deep_enrichment_completed" : "enrichment_completed",
    type: cancelled ? "warning" : enriched > 0 ? "success" : "info",
    title: cancelled ? `${label} arrêté` : `${label} terminé`,
    details: `${enriched} prospect${enriched > 1 ? "s" : ""} enrichi${enriched > 1 ? "s" : ""} sur ${total}${noData ? `, ${noData} sans donnée` : ""}${failed ? `, ${failed} en échec` : ""}`,
    workspaceId: job.workspaceId,
    metadata: { jobId, total, enriched, noData, failed, cancelled },
  });
}

async function finalizeAll(): Promise<void> {
  const jobs = await prisma.enrichmentJob.findMany({ where: { status: { in: ["RUNNING", "CANCELLING"] } }, select: { id: true } });
  for (const j of jobs) await finalizeJob(j.id);
}
