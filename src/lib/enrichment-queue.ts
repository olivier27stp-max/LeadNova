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
/** shouldStop : « Arrêter » demandé (vu ici ou relu en base) ; le travail n'envoie plus de recherche payée. */
export type EnrichProcessor = (kind: EnrichKind, prospectId: string, shouldStop?: () => boolean) => Promise<ItemOutcome>;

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

async function defaultProcessor(kind: EnrichKind, prospectId: string, shouldStop?: () => boolean): Promise<ItemOutcome> {
  const { enrichOne, deepEnrichOne } = await import("@/lib/enrichment");
  // Approfondissement : la tentative est comptée dans deepEnrichOne (pas comptée si « Arrêter » la coupe)
  if (kind === "deep") return deepEnrichOne(prospectId, { shouldStop });
  return enrichOne(prospectId, { shouldStop });
}

/** Tests : remplace le travail réel par une fonction simulée (null = travail réel). */
export function setEnrichmentProcessor(p: EnrichProcessor | null) {
  state().processor = p;
}

// ─── Mise en file ───

/** Verrou par espace de travail (pg_advisory_xact_lock, libéré à la fin de la transaction). */
const lockKey = (workspaceId: string) => "enrich:" + workspaceId;
/** Transactions très courtes : la réserve de connexions est petite (5), partagée avec les boucles et les pages. */
const TX_OPTS = { maxWait: 10_000, timeout: 20_000 };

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

  // Toute la décision (ajouter au travail en cours ou en créer un) se fait sous un verrou par espace de travail,
  // pris aussi par la fin d'un travail et par « Arrêter » : un double-clic, deux onglets ou deux serveurs passent
  // l'un après l'autre (jamais deux travaux en cours ; un ajout ne tombe jamais dans un travail qui se termine)
  const decided = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(o.workspaceId)}))`;
    const active = await tx.enrichmentJob.findFirst({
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
    if (active) {
      const existing = await tx.enrichmentJobItem.findMany({
        where: { jobId: active.id, prospectId: { in: ids } },
        select: { prospectId: true },
      });
      const have = new Set(existing.map((e) => e.prospectId));
      const fresh = ids.filter((id) => !have.has(id));
      let added = 0;
      if (fresh.length) {
        const c = await tx.enrichmentJobItem.createMany({
          data: fresh.map((prospectId) => ({ jobId: active.id, workspaceId: o.workspaceId, prospectId })),
          skipDuplicates: true,
        });
        added += c.count;
      }
      // Déjà traité dans ce travail : on le refait. Seulement s'il est terminé : un prospect en cours ou en attente
      // n'est jamais remis à zéro (sinon il était enrichi deux fois en même temps)
      const redo = ids.filter((id) => have.has(id));
      if (redo.length) {
        const r = await tx.enrichmentJobItem.updateMany({
          where: { jobId: active.id, prospectId: { in: redo }, status: { in: FINAL } },
          data: { status: "PENDING", attempts: 0, error: null, availableAt: new Date(), lockedUntil: null, finishedAt: null },
        });
        added += r.count;
      }
      const total = await tx.enrichmentJobItem.count({ where: { jobId: active.id } });
      return { jobId: active.id, added, total, appended: true };
    }
    const job = await tx.enrichmentJob.create({ data: { workspaceId: o.workspaceId, kind, status: "RUNNING" } });
    const c = await tx.enrichmentJobItem.createMany({
      data: ids.map((prospectId) => ({ jobId: job.id, workspaceId: o.workspaceId, prospectId })),
      skipDuplicates: true,
    });
    return { jobId: job.id, added: c.count, total: c.count, appended: false };
  }, TX_OPTS);
  const { jobId, added, total, appended } = decided;

  // Déjà tous dans le travail en cours (double-clic) : rien de nouveau, pas de deuxième « lancé » au journal
  if (added === 0) {
    if (o.start !== false) kickWorker();
    return { jobId, added, total, appended };
  }
  await logActivity({
    action: kind === "deep" ? "deep_enrich_started" : "enrichment_started",
    type: "info",
    title: kind === "deep" ? `Approfondissement lancé (${added} prospect${added > 1 ? "s" : ""})` : `Enrichissement lancé (${added} prospect${added > 1 ? "s" : ""})`,
    details: appended ? `Ajoutés à l'enrichissement en cours (${total} au total)` : undefined,
    workspaceId: o.workspaceId,
    metadata: { jobId, added, total, appended },
  });

  if (o.start !== false) kickWorker();
  return { jobId, added, total, appended };
}

// ─── Arrêt ───

export async function cancelEnrichment(workspaceId: string): Promise<boolean> {
  // Sous le même verrou que la mise en file et la fin du travail ; bascule conditionnelle : un travail qui vient de
  // se terminer n'est jamais « arrêté » après coup (pas de 2e message au journal)
  const jobId = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(workspaceId)}))`;
    const job = await tx.enrichmentJob.findFirst({ where: { workspaceId, status: "RUNNING" }, orderBy: { createdAt: "desc" } });
    if (!job) return null;
    const r = await tx.enrichmentJob.updateMany({ where: { id: job.id, status: "RUNNING" }, data: { status: "CANCELLING" } });
    if (r.count === 0) return null;
    await tx.enrichmentJobItem.updateMany({
      where: { jobId: job.id, status: "PENDING" },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    return job.id;
  }, TX_OPTS);
  if (!jobId) return false;
  state().cancelled.add(jobId);
  await finalizeJob(jobId);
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
export async function runWorker(opts: { now?: () => Date; /** Tests : délai de relecture de « Arrêter » en base */ watchMs?: number } = {}): Promise<void> {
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
  }, opts.watchMs ?? 5000);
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
  // « Arrêter » (cliqué ici, ou relu en base toutes les 5 s par runWorker pour un autre serveur) : gardé une fois vu.
  // Le travail abandonné continue en arrière-plan ; sans ce verrou, il ne verrait plus l'arrêt une fois le
  // travail terminé (finalizeJob retire l'arrêt de la mémoire) et reprendrait ses recherches payées
  let stopped = false;
  const shouldStop = () => (stopped ||= s.cancelled.has(item.jobId));
  try {
    const outcome = await untilCancelled(processor(job.kind as EnrichKind, item.prospectId, shouldStop), shouldStop);
    await prisma.enrichmentJobItem.update({
      where: { id: item.id },
      data: { status: outcome, error: null, lockedUntil: null, finishedAt: now() },
    });
  } catch (err) {
    if (err instanceof CancelledError) {
      stopped = true;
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
  } finally {
    // Prospect lâché (arrêt, ou délai de 90 s dépassé : ses écritures sont déjà refusées) : le travail laissé en
    // arrière-plan n'envoie plus aucune recherche payée (avant : après le délai, il les payait pour rien)
    stopped = true;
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

  // Plus rien à faire ? Vérifié sous le verrou de l'espace de travail : une sélection ajoutée au même moment
  // (autre onglet, autre serveur) attend la fin de cette vérification, puis voit le travail terminé et en crée un
  // nouveau ; jamais de prospect « en attente » dans un travail terminé
  const from = job.status; // lu une seule fois : la décision se prend sur l'état vu ici
  const cancelled = from === "CANCELLING";
  const busy = { jobId, status: cancelled ? "RUNNING" : { in: ["PENDING", "RUNNING"] } };
  if (await prisma.enrichmentJobItem.count({ where: busy })) return; // encore du travail (sans verrou : cas courant)
  const won = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(job.workspaceId)}))`;
    if (await tx.enrichmentJobItem.count({ where: busy })) return false;
    const done = await tx.enrichmentJob.updateMany({
      where: { id: jobId, status: from },
      data: { status: cancelled ? "CANCELLED" : "DONE", finishedAt: new Date(), current: null },
    });
    if (done.count === 0) return false; // déjà terminé par une autre boucle ou un autre serveur
    // Arrêt : un prospect remis dans la file juste avant (nouvel essai, reprise) est annulé, jamais « en attente » pour toujours
    if (cancelled) {
      await tx.enrichmentJobItem.updateMany({ where: { jobId, status: "PENDING" }, data: { status: "CANCELLED", finishedAt: new Date() } });
    }
    return true;
  }, TX_OPTS);
  if (!won) return;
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
