// File de découverte PERSISTANTE (tables discovery_jobs / discovery_tasks / discovery_job_prospects / discovery_rejections).
//
// Pourquoi : l'ancienne découverte tournait dans la mémoire du serveur (promesse lancée « dans le vide » + avancement
// dans globalThis). Un déploiement la tuait sans bruit, et le rattachement à la campagne, fait seulement à la fin,
// était perdu avec elle.
//
// Maintenant (même modèle que src/lib/enrichment-queue.ts) :
//  - une découverte = un travail en base + une tâche par ville (PENDING → RUNNING → DONE | FAILED | CANCELLED | SKIPPED) ;
//  - chaque tâche est prise avec un BAIL (lockedUntil) : serveur arrêté en plein travail → tâche reprise à l'expiration ;
//  - les résultats Google Maps reçus sont gardés dans la tâche (raw) AVANT le filtrage : une reprise ne repaie rien ;
//  - le planificateur relance le travailleur chaque minute et au démarrage ;
//  - erreurs passagères : nouvel essai différé (3 tentatives) ; clé ou crédits refusés : arrêt propre de tout le travail ;
//  - fin du travail (finalisation, avec bail aussi) : rattachement à la campagne des nouveaux prospects ET des prospects
//    déjà connus encore libres, compteur mensuel, journal d'activité ; l'avancement est lu en base.
import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { logActivity, generateBatchId, type LogActivityParams } from "@/lib/activity";
import { CancelledError } from "@/lib/cancellable";
import {
  loadTargetingSettings, loadQueryMemory, rememberCityQueries, searchCity, processCity, buildPageCache,
  ECONOMIC_PLAN, LEGACY_PLAN,
  type CitySearch, type CityContext, type SearchPlan, type TargetingSettings, type KeptSummary, type QueryStat,
  type SearchResult,
} from "@/lib/discovery";
import { expandSearchTerms } from "@/lib/discovery-terms";
import { runAgeTargetingForBatch } from "@/lib/age-targeting";
import groundTruthData from "@/data/benchmark-toiture-drummondville.json";

const ACTIVE = ["RUNNING", "CANCELLING", "FINALIZING"];
export const MAX_TASK_ATTEMPTS = 3;
/** Bail d'une ville en cours : prolongé à chaque étape (recherches, sites, enregistrement). */
export const TASK_LEASE_MS = 15 * 60_000;
/** Au-delà, le bail d'une ville n'est plus prolongé (serveur figé : la ville expire et reprend ailleurs). */
const MAX_TASK_RUN_MS = 60 * 60_000;
/** Bail de la finalisation (le ciblage par âge peut chercher l'année de nombreux prospects). */
const FINALIZE_LEASE_MS = 20 * 60_000;
const SHOW_FINISHED_MS = 15 * 60_000;
/** Outscraper : 3 $ US / 1 000 résultats (au-delà des 500 gratuits par 30 jours). */
export const PRICE_PER_RESULT = 0.003;
/** Résultats bruts gardés 7 jours (reprise, vérification), rejets 60 jours. */
const RAW_KEEP_DAYS = 7;
const REJECTION_KEEP_DAYS = 60;

export interface BenchmarkPair {
  label: string;
  city: string;
  keywords: string[];
  /** Calculés au lancement (catégories Google + mots-clés) */
  terms?: string[];
  addedTerms?: string[];
  /** Liste de référence (fichier src/data) */
  groundTruth?: "toiture-drummondville";
  expected?: string;
  /** Ce que l'ancienne découverte avait donné (audit du 29 nov. 2026) */
  before?: string;
}

interface JobSettings {
  targeting: TargetingSettings;
  terms: string[];
  addedTerms: string[];
  targetCities: string[];
  plan: SearchPlan;
  companyAge?: string | null;
  pairs?: BenchmarkPair[];
}

// ─── État du processus (un seul travailleur par serveur) ───
interface WorkerState {
  running: boolean;
  cancelled: Set<string>;
  lastCleanup: number;
}
const G = globalThis as unknown as { __discoveryQueue?: WorkerState };
function state(): WorkerState {
  return (G.__discoveryQueue ??= { running: false, cancelled: new Set(), lastCleanup: 0 });
}

export class DiscoveryConflictError extends Error {}
export class DiscoveryInputError extends Error {}

async function assertNoActiveJob(workspaceId: string) {
  const active = await prisma.discoveryJob.findFirst({
    where: { workspaceId, status: { in: ACTIVE } },
    select: { kind: true },
  });
  if (active) {
    throw new DiscoveryConflictError(
      active.kind === "benchmark"
        ? "Un banc d'essai est en cours : attends sa fin ou arrête-le avant de lancer une découverte."
        : "Une découverte est déjà en cours pour cet espace de travail. Attendez qu'elle se termine ou arrêtez-la."
    );
  }
}

const json = (v: unknown) => v as Prisma.InputJsonValue;

/**
 * Villes en attente qu'on peut abandonner sans perte : celles qui n'ont encore rien payé (raw vide).
 * Une ville qui a des résultats payés (reprise après redémarrage, nouvel essai) est toujours traitée, même après
 * « Arrêter » ou la cible atteinte : on enregistre ce qui a été payé, sans nouvelle recherche.
 */
async function dropUnpaidPending(jobId: string, status: "CANCELLED" | "SKIPPED", at: Date, error?: string): Promise<number> {
  // Sans lire les résultats (raw peut peser plusieurs Mo) : seulement « vide ou non »
  await prisma.discoveryTask.updateMany({
    where: { jobId, status: "PENDING", raw: { equals: Prisma.DbNull } },
    data: { status, finishedAt: at, ...(error ? { error } : {}) },
  });
  return prisma.discoveryTask.count({ where: { jobId, status: "PENDING", raw: { not: Prisma.DbNull } } });
}

/** Rend la main à la file (une ville payée attend encore d'être enregistrée) : jamais de finalisation par-dessus. */
async function handBack(jobId: string, job: { status: string }) {
  // Statut décidé en base : sans arrêt enregistré, la file reprend ; un « Arrêter » enregistré entre-temps
  // (cancelRequested), même entre les deux écritures, donne toujours CANCELLING — jamais écrasé par RUNNING
  await prisma.discoveryJob.updateMany({
    where: { id: jobId, status: "FINALIZING", cancelRequested: false },
    data: { status: job.status === "CANCELLING" ? "CANCELLING" : "RUNNING", lockedUntil: null, phase: null, result: Prisma.DbNull },
  });
  // (result effacé : la prochaine finalisation refait le rattachement à la campagne, sans doublon, avec les villes reprises)
  await prisma.discoveryJob.updateMany({
    where: { id: jobId, status: "FINALIZING" },
    data: { status: "CANCELLING", lockedUntil: null, phase: null, result: Prisma.DbNull },
  });
}

/** Deux lancements simultanés : l'index unique partiel (un travail actif par espace) refuse le 2e. */
async function createJob(data: Prisma.DiscoveryJobUncheckedCreateInput) {
  try {
    return await prisma.discoveryJob.create({ data });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      throw new DiscoveryConflictError("Une découverte ou un banc d'essai est déjà en cours pour cet espace de travail. Attendez qu'il se termine ou arrêtez-le.");
    }
    throw err;
  }
}

// ─── Mise en file ───

export async function enqueueDiscovery(o: {
  workspaceId: string;
  city: string;
  industry?: string;
  target: number;
  campaignId?: string | null;
  userId?: string;
  start?: boolean;
}) {
  await assertNoActiveJob(o.workspaceId);
  const targeting = await loadTargetingSettings(o.workspaceId);
  const cities = o.city === "all" ? targeting.cities : [o.city];
  if (cities.length === 0) {
    throw new DiscoveryInputError("Aucune ville configurée dans Ciblage. Allez dans Paramètres > Ciblage pour ajouter des villes.");
  }
  if (targeting.keywords.length === 0 && targeting.searchQueries.length === 0) {
    throw new DiscoveryInputError("Aucun mot-clé ou requête configuré dans Ciblage. Allez dans Paramètres > Ciblage pour ajouter les mots-clés du métier.");
  }
  const auto = targeting.autoTerms !== false;
  const wide = targeting.wideSearch !== false;
  const { terms, added } = await expandSearchTerms(o.workspaceId, targeting.keywords, auto);
  const settings: JobSettings = {
    targeting,
    terms,
    addedTerms: added,
    targetCities: cities,
    plan: { ...ECONOMIC_PLAN, autoTerms: auto, neighbours: wide, adaptiveDepth: wide },
    companyAge: targeting.companyAge ?? null,
  };
  const job = await createJob({
    workspaceId: o.workspaceId,
    kind: "discover",
    target: o.target,
    campaignId: o.campaignId || null,
    batchId: generateBatchId(),
    industry: o.industry || null,
    settings: json(settings),
    current: cities[0],
    // Les villes sont créées dans la MÊME écriture que le travail : jamais un travail visible sans ses villes
    // (un travailleur l'aurait terminé « 0 résultat » et ses villes seraient restées en attente pour toujours)
    tasks: { createMany: { data: cities.map((city, ord) => ({ workspaceId: o.workspaceId, city, ord })) } },
  });
  await logActivity({
    workspaceId: o.workspaceId,
    userId: o.userId,
    action: "discovery_started",
    type: "info",
    title: `Découverte lancée (${cities.length === 1 ? cities[0] : `${cities.length} villes`})`,
    details: added.length ? `Catégories Google ajoutées : ${added.join(", ")}` : undefined,
    importBatchId: job.batchId,
    metadata: { jobId: job.id, cities: cities.length, target: o.target, campaign_id: o.campaignId ?? null, added_terms: added },
  });
  if (o.start !== false) kickDiscoveryWorker();
  return { jobId: job.id, totalCities: cities.length, target: o.target, addedTerms: added };
}

const TOITURE = ["couvreur", "toiture", "réfection de toiture", "bardeaux", "toit plat", "membrane élastomère"];
const LAVAGE = ["lavage de vitres", "laveur de vitres", "lavage à pression"];

/** Banc d'essai de l'audit : toiture Drummondville en premier (liste de référence), puis 3 villes et un 2e métier. */
export const DEFAULT_BENCHMARK_PAIRS: BenchmarkPair[] = [
  { label: "Toiture — Drummondville", city: "Drummondville", keywords: TOITURE, groundTruth: "toiture-drummondville", expected: "11–12 couvreurs actifs dans la ville (22 listés), ~25 à 30 km (39 listés)", before: "2 affichés sous Drummondville, 7 dans la région" },
  { label: "Toiture — Saguenay", city: "Saguenay", keywords: TOITURE, expected: "~25–40 (estimé)", before: "0" },
  { label: "Toiture — Victoriaville", city: "Victoriaville", keywords: TOITURE, expected: "~10–15 (estimé)", before: "4" },
  { label: "Toiture — Sherbrooke (témoin)", city: "Sherbrooke", keywords: TOITURE, expected: "~35–50 (estimé)", before: "22 (+8 villes voisines)" },
  { label: "Lavage / vitres — Drummondville", city: "Drummondville", keywords: LAVAGE, expected: "~10–15 (estimé)", before: "~7 dans la campagne" },
];

/**
 * Banc d'essai (mesure réelle, rien n'est enregistré) : pour chaque couple métier + ville, la recherche « après »
 * (mode économique) puis « avant » (ancien plan : mots-clés seulement, 20 résultats, pas de voisines). La mesure
 * « avant » réutilise les pages déjà reçues par « après » : mêmes réponses de Google, presque sans frais.
 */
export async function enqueueBenchmark(o: { workspaceId: string; pairs?: BenchmarkPair[]; userId?: string; start?: boolean }) {
  if (!process.env.OUTSCRAPER_API_KEY) {
    throw new DiscoveryInputError("Le banc d'essai mesure les recherches Outscraper : la clé OUTSCRAPER_API_KEY n'est pas configurée sur le serveur.");
  }
  await assertNoActiveJob(o.workspaceId);
  const targeting = await loadTargetingSettings(o.workspaceId);
  const pairs: BenchmarkPair[] = [];
  for (const p of o.pairs ?? DEFAULT_BENCHMARK_PAIRS) {
    const { terms, added } = await expandSearchTerms(o.workspaceId, p.keywords, true);
    pairs.push({ ...p, terms, addedTerms: added });
  }
  const settings: JobSettings = {
    // Recherches modèles et âge propres à l'espace de travail : hors mesure
    targeting: { ...targeting, searchQueries: [], companyAge: undefined },
    terms: [],
    addedTerms: [],
    targetCities: [],
    plan: ECONOMIC_PLAN,
    pairs,
  };
  const job = await createJob({
    workspaceId: o.workspaceId, kind: "benchmark", target: 0, batchId: generateBatchId(), settings: json(settings), current: pairs[0]?.label,
    tasks: {
      createMany: {
        data: pairs.flatMap((p, i) => [
          { workspaceId: o.workspaceId, city: p.city, ord: i * 2, config: "apres" },
          { workspaceId: o.workspaceId, city: p.city, ord: i * 2 + 1, config: "avant" },
        ]),
      },
    },
  });
  await logActivity({
    workspaceId: o.workspaceId,
    userId: o.userId,
    action: "discovery_benchmark_started",
    type: "info",
    title: `Banc d'essai de la découverte lancé (${pairs.length} couples métier + ville)`,
    metadata: { jobId: job.id, pairs: pairs.map((p) => p.label) },
  });
  if (o.start !== false) kickDiscoveryWorker();
  return { jobId: job.id, pairs: pairs.length };
}

// ─── Arrêt ───

/** Vrai seulement quand CET appel enregistre l'arrêt (un 2e clic, un 2e onglet : faux, rien n'est journalisé deux fois). */
export async function cancelDiscovery(workspaceId: string, kind: "discover" | "benchmark" = "discover"): Promise<boolean> {
  // Le statut peut changer sous l'appel (finalisation qui démarre ou rend la main sur un autre serveur) : relu, 3 fois au plus
  for (let i = 0; i < 3; i++) {
    const job = await prisma.discoveryJob.findFirst({
      where: { workspaceId, kind, status: { in: ["RUNNING", "CANCELLING", "FINALIZING"] } },
      orderBy: { createdAt: "desc" },
    });
    if (!job || job.status === "CANCELLING") return false; // rien en cours, ou arrêt déjà demandé
    if (job.status === "RUNNING") {
      const moved = await prisma.discoveryJob.updateMany({
        where: { id: job.id, status: "RUNNING" },
        data: { status: "CANCELLING", cancelRequested: true, phase: "Arrêt en cours…" },
      });
      if (moved.count === 1) {
        state().cancelled.add(job.id);
        const paid = await dropUnpaidPending(job.id, "CANCELLED", new Date());
        await finalizeJob(job.id);
        if (paid > 0) kickDiscoveryWorker(); // ville déjà payée : enregistrée sans attendre la prochaine minute
        return true;
      }
      continue;
    }
    // Recherches finies (finalisation) : on arrête la recherche des années (payante) ; le rattachement déjà fait reste
    if (job.cancelRequested) return false;
    const late = await prisma.discoveryJob.updateMany({
      where: { id: job.id, status: "FINALIZING", cancelRequested: false },
      data: { cancelRequested: true, phase: "Arrêt en cours…" },
    });
    if (late.count === 1) {
      state().cancelled.add(job.id);
      return true;
    }
  }
  return false;
}

// ─── Avancement (lu en base, même forme que l'ancien avancement en mémoire) ───

export interface DiscoveryProgressView {
  status: "idle" | "running" | "done" | "error" | "cancelled";
  jobId?: string;
  /** Lot des prospects créés par cette découverte (Prospect.importBatchId) : vue « en direct » de /prospects */
  batchId?: string;
  target: number;
  found: number;
  newCount: number;
  knownCount: number;
  filteredOut: number;
  filterPhase: string;
  currentCity: string;
  round: number;
  startedAt: number;
  totalCities: number;
  completedCities: number;
  error?: string;
  result?: Record<string, unknown>;
}

export async function getDiscoveryProgress(workspaceId: string, kind: "discover" | "benchmark" = "discover", now: Date = new Date()): Promise<DiscoveryProgressView> {
  const idle: DiscoveryProgressView = { status: "idle", target: 0, found: 0, newCount: 0, knownCount: 0, filteredOut: 0, filterPhase: "", currentCity: "", round: 1, startedAt: 0, totalCities: 0, completedCities: 0 };
  const job = await prisma.discoveryJob.findFirst({ where: { workspaceId, kind }, orderBy: { createdAt: "desc" } });
  if (!job) return idle;
  const finished = !ACTIVE.includes(job.status);
  // Le banc d'essai reste consultable ; une découverte terminée redevient « idle » après 15 min
  if (kind === "discover" && finished && job.finishedAt && now.getTime() - new Date(job.finishedAt).getTime() > SHOW_FINISHED_MS) return idle;

  const totalCities = await prisma.discoveryTask.count({ where: { jobId: job.id } });
  const open = await prisma.discoveryTask.count({ where: { jobId: job.id, status: { in: ["PENDING", "RUNNING"] } } });
  const status = !finished ? "running" : job.status === "DONE" ? "done" : job.status === "CANCELLED" ? "cancelled" : "error";
  return {
    status,
    jobId: job.id,
    batchId: job.batchId,
    target: job.target,
    found: job.foundCount,
    newCount: job.newCount,
    knownCount: job.knownCount,
    filteredOut: job.filteredOut,
    filterPhase: finished ? "" : job.phase ?? "",
    currentCity: finished ? "" : job.current ?? "",
    round: 1,
    startedAt: new Date(job.createdAt).getTime(),
    totalCities,
    completedCities: totalCities - open,
    error: status === "error"
      ? `${job.error || "La découverte a échoué."}${job.newCount > 0 ? ` (${job.newCount} nouveau${job.newCount > 1 ? "x" : ""} prospect${job.newCount > 1 ? "s" : ""} enregistré${job.newCount > 1 ? "s" : ""} avant l'arrêt)` : ""}`
      : undefined,
    result: finished && job.result ? (job.result as Record<string, unknown>) : undefined,
  };
}

// ─── Travailleur ───

/** Lance le travailleur s'il ne tourne pas déjà (sans attendre). Appelé à la mise en file et chaque minute. */
export function kickDiscoveryWorker(): void {
  const s = state();
  if (s.running) return;
  s.running = true;
  runDiscoveryWorker()
    .catch((err) => console.error("[discovery-queue] travailleur arrêté sur une erreur (relancé à la prochaine minute) :", err instanceof Error ? err.message : err))
    .finally(() => { s.running = false; });
}

/** Une passe : reprise des villes abandonnées, puis les villes une à une jusqu'à vider la file. */
export async function runDiscoveryWorker(opts: { now?: () => Date } = {}): Promise<void> {
  const now = opts.now ?? (() => new Date());
  await recoverStale(now());
  for (;;) {
    const task = await claimNext(now());
    if (!task) break;
    await processTask(task, now);
  }
  await cleanupOld(now());
}

type ClaimedTask = {
  id: string;
  jobId: string;
  workspaceId: string;
  city: string;
  ord: number;
  config: string | null;
  attempts: number;
  raw: unknown;
};

/** Prend la prochaine ville (un seul travail à la fois par ville ; conditionnel : jamais deux fois la même). */
async function claimNext(at: Date): Promise<ClaimedTask | null> {
  const jobs = await prisma.discoveryJob.findMany({
    where: { status: { in: ["RUNNING", "CANCELLING"] } },
    orderBy: { createdAt: "asc" },
    select: { id: true, kind: true, target: true, newCount: true, status: true, error: true, cancelRequested: true },
  });
  for (const job of jobs) {
    // Arrêtée, crédits refusés ou cible atteinte : les villes qui n'ont rien payé ne sont pas cherchées ; celles qui
    // ont des résultats payés sont encore traitées (sans nouvelle recherche)
    const stopped = job.status !== "RUNNING" || job.cancelRequested || !!job.error || (job.kind === "discover" && job.target > 0 && job.newCount >= job.target);
    if (stopped) await dropUnpaidPending(job.id, job.status === "RUNNING" ? "SKIPPED" : "CANCELLED", at);
    const busy = await prisma.discoveryTask.count({ where: { jobId: job.id, status: "RUNNING" } });
    if (busy > 0) continue;
    const cand = await prisma.discoveryTask.findFirst({
      // Banc d'essai : « avant » réutilise les pages de « après » → jamais pris avant lui, même s'il attend un nouvel essai
      where: { jobId: job.id, status: "PENDING", ...(job.kind === "benchmark" ? {} : { availableAt: { lte: at } }) },
      orderBy: { ord: "asc" },
    });
    if (!cand) {
      await finalizeJob(job.id, at);
      continue;
    }
    if (new Date(cand.availableAt) > at) continue; // banc d'essai : la ville suivante attend celle-ci
    const attempts = (cand.attempts ?? 0) + 1; // jeton de cette prise (la prise échoue si un autre serveur l'a prise)
    let won: { count: number };
    try {
      won = await prisma.discoveryTask.updateMany({
        where: { id: cand.id, status: "PENDING", attempts: cand.attempts ?? 0 },
        data: { status: "RUNNING", attempts: { increment: 1 }, lockedUntil: new Date(at.getTime() + TASK_LEASE_MS) },
      });
    } catch (err) {
      // Index unique (une seule ville en cours par travail) : un autre serveur vient d'en prendre une → travail suivant
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
      throw err;
    }
    if (won.count === 1) {
      return { id: cand.id, jobId: cand.jobId, workspaceId: cand.workspaceId, city: cand.city, ord: cand.ord, config: cand.config, attempts, raw: cand.raw };
    }
  }
  return null;
}

/** Erreur passagère (réseau, base, délai) : vaut un nouvel essai. */
export function isTransient(msg: string): boolean {
  return /timeout|délai|ECONN|ETIMEDOUT|EAI_AGAIN|socket|fetch failed|network|P1001|P1017|P2024|Can't reach database|Connection terminated|too many clients/i.test(msg);
}

async function processTask(task: ClaimedTask, now: () => Date): Promise<void> {
  const s = state();
  const job = await prisma.discoveryJob.findUnique({ where: { id: task.jobId } });
  // Travail arrêté : seule une ville qui a déjà des résultats payés est encore traitée (enregistrés, sans nouvelle recherche)
  // Jeton de la prise (attempts, augmenté à chaque prise) : si un autre serveur reprend la ville (bail expiré), toutes
  // les écritures de celui-ci sur la ville échouent sans bruit — jamais par-dessus la reprise
  const own = { id: task.id, status: "RUNNING", attempts: task.attempts };
  if (!job || (job.status !== "RUNNING" && !(job.status === "CANCELLING" && task.raw))) {
    // Prise au moment où une finalisation démarrait (autre serveur) : remise dans la file, la finalisation rend la main.
    // Seulement après « Arrêter » ou un refus de crédits, une ville qui n'a rien payé est annulée.
    if (job?.status === "FINALIZING" && (task.raw || !(job.cancelRequested || job.error))) {
      await prisma.discoveryTask.updateMany({ where: own, data: { status: "PENDING", lockedUntil: null, availableAt: now(), attempts: { decrement: 1 } } });
    } else {
      await prisma.discoveryTask.updateMany({ where: own, data: { status: "CANCELLED", lockedUntil: null, finishedAt: now() } });
    }
    await finalizeJob(task.jobId, now());
    return;
  }
  // Plus aucune nouvelle recherche payée : cible atteinte, crédits refusés, ou ville payée déjà reprise 3 fois
  // (on enregistre seulement ce qui est payé)
  const targetReached = job.kind === "discover" && job.target > 0 && job.newCount >= job.target;
  let noMoreSearch = targetReached || !!job.error || task.attempts > MAX_TASK_ATTEMPTS;
  if (noMoreSearch && !task.raw) {
    // Cible atteinte ou crédits refusés pendant que la ville attendait (autre serveur) : rien de payé, rien à chercher
    await prisma.discoveryTask.updateMany({ where: own, data: { status: job.error ? "CANCELLED" : "SKIPPED", lockedUntil: null, finishedAt: now() } });
    await finalizeJob(job.id, now());
    return;
  }
  const settings = job.settings as unknown as JobSettings;
  const benchmark = job.kind === "benchmark";
  const pair = benchmark ? settings.pairs?.[Math.floor(task.ord / 2)] : undefined;
  const before = task.config === "avant";
  const label = pair ? `${pair.label} (${before ? "avant" : "après"})` : task.city;

  // Étape en cours + prolongation du bail : écritures une à la fois et au plus toutes les 2 s
  let stopRequested = job.status !== "RUNNING";
  let lost = false; // ville reprise par un autre serveur : plus aucune recherche ni écriture ici
  let paid = !!task.raw; // des résultats payés sont enregistrés dans la ville
  const lose = () => {
    if (lost) return;
    lost = true;
    console.error(`[discovery-queue] ${label} : ville reprise par un autre serveur (bail perdu) — plus aucune recherche ni écriture ici`);
  };
  // « Arrêter » : CANCELLING ou cancelRequested. Une finalisation passagère (autre serveur, qui rend la main) n'en est pas un.
  const stopSeen = (j: { status: string; cancelRequested: boolean } | null) =>
    !j || (j.status !== "RUNNING" && j.status !== "FINALIZING") || j.cancelRequested;
  let lastWrite = 0;
  let chain: Promise<void> = Promise.resolve();
  const onPhase = (phase: string): Promise<void> => {
    const t = Date.now();
    if (t - lastWrite < 2000) return chain;
    lastWrite = t;
    chain = chain.then(async () => {
      if (lost) return;
      try {
        const j = await prisma.discoveryJob.findUnique({ where: { id: job.id }, select: { status: true, cancelRequested: true } });
        if (stopSeen(j)) stopRequested = true;
        const r = await prisma.discoveryTask.updateMany({ where: own, data: { lockedUntil: new Date(now().getTime() + TASK_LEASE_MS) } });
        if (r.count === 0) { lose(); return; }
        await prisma.discoveryJob.update({ where: { id: job.id }, data: { phase: stopRequested ? `Arrêt — résultats déjà payés : ${phase.toLowerCase()}` : phase } });
      } catch { /* l'avancement n'est qu'indicatif */ }
    });
    return chain;
  };
  const isCancelled = () => stopRequested || lost || s.cancelled.has(job.id);
  // Juste avant chaque recherche payée, relu en base (dans la même file que les autres écritures, une requête à la
  // fois ; les recherches d'une même vague partagent la relecture) : la ville est-elle toujours à ce serveur, « Arrêter »
  // a-t-il été cliqué (sur n'importe quel serveur), les crédits ou la cible ont-ils arrêté la découverte entre-temps ?
  // Une lecture impossible fait échouer CETTE recherche (non mémorisée), jamais un faux arrêt.
  let checking: Promise<boolean> | null = null;
  const canSend = (): Promise<boolean> => {
    if (isCancelled() || noMoreSearch) return Promise.resolve(false);
    if (checking) return checking;
    const p = chain.then(async () => {
      try {
        if ((await prisma.discoveryTask.count({ where: own })) === 0) { lose(); return false; }
        const j = await prisma.discoveryJob.findUnique({
          where: { id: job.id },
          select: { status: true, cancelRequested: true, error: true, newCount: true, target: true },
        });
        if (stopSeen(j)) { stopRequested = true; return false; }
        // Crédits refusés ou cible atteinte par une autre ville : la ville finit « terminée » avec ce qui est payé
        if (j!.error || (job.kind === "discover" && j!.target > 0 && j!.newCount >= j!.target)) { noMoreSearch = true; return false; }
        return !isCancelled();
      } finally {
        checking = null;
      }
    });
    checking = p;
    chain = p.then(() => {}, () => {});
    return p;
  };
  // Bail prolongé chaque minute pendant toute la ville (pages « en attente », validation IA des noms…) ; arrêté si la
  // ville reste bloquée plus d'une heure, pour qu'un serveur figé la laisse expirer et reprendre ailleurs
  const startedAt = Date.now();
  const beat = setInterval(() => {
    if (lost || Date.now() - startedAt > MAX_TASK_RUN_MS) return;
    chain = chain.then(async () => {
      try {
        const r = await prisma.discoveryTask.updateMany({ where: own, data: { lockedUntil: new Date(now().getTime() + TASK_LEASE_MS) } });
        if (r.count === 0) lose();
      } catch { /* prochain battement */ }
    });
  }, 60_000);
  beat.unref?.();
  // Dernière vérification avant d'enregistrer des prospects : la ville est toujours à ce serveur
  const assertOwner = async () => {
    await chain;
    if (!lost) {
      const r = await prisma.discoveryTask.updateMany({ where: own, data: { lockedUntil: new Date(now().getTime() + TASK_LEASE_MS) } });
      if (r.count === 0) lose();
    }
    if (lost) throw new CancelledError();
  };
  // Résultats payés gardés après chaque vague de recherches (un redémarrage en pleine ville ne les repaie pas)
  let prevRecords = 0;
  // Reprise : la recherche rejouée peut ne pas redemander toutes les pages déjà payées (ordre d'arrivée différent,
  // « Arrêter », liste changée) — elles sont ajoutées telles quelles, jamais perdues
  let resumed: CitySearch | null = null;
  const keepResumed = (sr: CitySearch): CitySearch => {
    if (!resumed) return sr;
    const results = [...sr.results];
    const pages = { ...(sr.pages ?? {}) };
    for (const [k, [a, b]] of Object.entries(resumed.pages ?? {})) {
      if (pages[k]) continue;
      const start = results.length;
      results.push(...resumed.results.slice(a, b));
      pages[k] = [start, results.length];
    }
    const ran = new Set(sr.queries.map((st) => st.query));
    const queries = [...sr.queries, ...resumed.queries.filter((st) => !ran.has(st.query))];
    return { ...sr, results, pages, queries };
  };
  const withPrev = (sr: CitySearch): CitySearch => ({ ...keepResumed(sr), records: prevRecords + sr.records });
  const onCheckpoint = (partial: CitySearch): Promise<void> => {
    chain = chain.then(async () => {
      if (lost) return;
      try {
        const r = await prisma.discoveryTask.updateMany({
          where: own,
          data: { raw: json(withPrev(partial)), lockedUntil: new Date(now().getTime() + TASK_LEASE_MS) },
        });
        if (r.count === 0) lose();
        else paid = true;
      } catch { /* la sauvegarde finale suit */ }
    });
    return chain;
  };

  try {
    await prisma.discoveryJob.update({
      where: { id: job.id },
      data: { current: label, phase: job.status === "RUNNING" ? "Recherches Google Maps…" : "Arrêt — enregistrement des résultats déjà payés…" },
    });
    const ctx: CityContext = pair
      ? {
          workspaceId: job.workspaceId,
          city: pair.city,
          settings: { ...settings.targeting, keywords: pair.keywords },
          terms: before ? pair.keywords : pair.terms ?? pair.keywords,
          targetCities: [pair.city],
          plan: before ? LEGACY_PLAN : ECONOMIC_PLAN,
          isCancelled,
          canSend,
          assertOwner,
          onPhase,
          onCheckpoint,
          ignoreExisting: true,
        }
      : {
          workspaceId: job.workspaceId,
          city: task.city,
          settings: settings.targeting,
          terms: settings.terms,
          targetCities: settings.targetCities,
          plan: settings.plan,
          industry: job.industry ?? undefined,
          isCancelled,
          canSend,
          assertOwner,
          onPhase,
          onCheckpoint,
          memory: await loadQueryMemory(job.workspaceId, now()),
          // Cible : on cesse de chercher dans la ville vers 2× le nombre de nouveaux prospects encore voulus
          wantNew: job.target > 0 ? Math.max(0, job.target - job.newCount) : undefined,
        };
    const cache = new Map<string, SearchResult[]>();
    if (pair && before) {
      const after = await prisma.discoveryTask.findFirst({ where: { jobId: job.id, ord: task.ord - 1 }, select: { raw: true } });
      if (after?.raw) for (const [k, v] of buildPageCache(after.raw as unknown as CitySearch)) cache.set(k, v);
    }

    // Résultats déjà payés (reprise après un redémarrage) : on ne recherche pas une 2e fois
    let search = task.raw as CitySearch | null;
    if (search && search.complete === false && !isCancelled() && !noMoreSearch) {
      // Ville interrompue en pleine recherche : les pages reçues sont réutilisées, seules les suivantes sont payées
      for (const [k, v] of buildPageCache(search)) cache.set(k, v);
      prevRecords = search.records ?? 0;
      resumed = search;
      ctx.finishedQueries = new Set(search.queries.filter((st) => !st.truncated && !st.error).map((st) => st.query));
      // Recherches payées restées « en attente » à la coupure : relues gratuitement, jamais renvoyées
      const waiting = Object.entries(search.pending ?? {}).filter(([k]) => !cache.has(k));
      if (waiting.length) ctx.pendingLocations = new Map(waiting);
      search = null;
    }
    if (cache.size) ctx.pageCache = cache;
    if (!search) {
      search = withPrev(await searchCity(ctx));
      await chain;
      if (!lost) {
        const saved = await prisma.discoveryTask.updateMany({ where: own, data: { raw: json(search) } });
        if (saved.count === 0) lose();
        else paid = true;
      }
      if (lost) {
        console.error(`[discovery-queue] ${label} : ${search.records} résultat(s) payé(s) ici non enregistrés (la ville continue sur l'autre serveur depuis sa dernière sauvegarde)`);
        return;
      }
    }
    // Prospects déjà apportés par une AUTRE ville de cette découverte (une reprise de la même ville reste « nouveau »)
    const jobProspectIds = benchmark
      ? undefined
      : new Set((await prisma.discoveryJobProspect.findMany({ where: { jobId: job.id }, select: { prospectId: true, taskId: true } }))
          .filter((l) => l.taskId !== task.id)
          .map((l) => l.prospectId));
    const outcome = await processCity(ctx, search, { batchId: job.batchId, dryRun: benchmark, jobProspectIds });
    await assertOwner(); // liens, mémoire et statut : seulement par le serveur qui a encore la ville
    // Une ville coupée par la cible ou les crédits n'est pas « arrêtée » par l'utilisateur
    const cancelled = outcome.cancelled || stopRequested || s.cancelled.has(job.id) || (search.complete === false && !search.quotaError && !noMoreSearch);

    const knownIds = outcome.known.filter((id) => !outcome.created.includes(id));
    const reusedIds = outcome.reused.filter((id) => !outcome.created.includes(id) && !knownIds.includes(id) && !jobProspectIds?.has(id));
    // Écritures dans un ordre sûr : liens et mémoire (idempotents), puis la ville terminée, puis les rejets (une seule fois)
    if (!benchmark) {
      const links = [
        ...outcome.created.map((prospectId) => ({ prospectId, kind: "NEW" })),
        ...knownIds.map((prospectId) => ({ prospectId, kind: "KNOWN" })),
        ...reusedIds.map((prospectId) => ({ prospectId, kind: "REUSED" })),
      ];
      if (links.length) {
        await prisma.discoveryJobProspect.createMany({
          data: links.map((l) => ({ ...l, jobId: job.id, workspaceId: job.workspaceId, taskId: task.id })),
          skipDuplicates: true,
        });
      }
      // Mémoire APRÈS l'enregistrement : les recherches finies seulement (interrompues ou en échec exclues par processCity)
      await rememberCityQueries(job.workspaceId, task.city, outcome.perQuery, now());
    }

    const stats = {
      found: outcome.found,
      created: outcome.created.length,
      known: knownIds.length,
      reused: reusedIds.length,
      rejected: outcome.rejections.length,
      drops: outcome.drops,
      records: search.records,
      avoided: search.avoided,
      skipped: search.skipped.length,
      queries: search.queries,
      errors: outcome.errors.slice(0, 10),
      ...(search.quotaError ? { quotaError: search.quotaError } : {}),
      ...(benchmark ? { kept: outcome.kept.map(({ name, city, searchCity: sc, phone, website, placeId }) => ({ name, city, searchCity: sc, phone, website, placeId })) } : {}),
    };
    const fin = await prisma.discoveryTask.updateMany({
      where: own,
      data: { status: cancelled ? "CANCELLED" : "DONE", stats: json(stats), newCount: outcome.created.length, error: null, lockedUntil: null, finishedAt: now() },
    });
    if (fin.count === 0) { lose(); return; }
    // Point de non-retour : la ville est enregistrée ; une erreur ensuite est seulement notée (jamais de 2e passage)
    if (!benchmark && outcome.rejections.length) {
      try {
        await prisma.discoveryRejection.createMany({
          data: outcome.rejections.map((r) => ({
            jobId: job.id,
            workspaceId: job.workspaceId,
            companyName: r.companyName.slice(0, 300),
            city: r.city || null,
            stage: r.stage,
            reason: r.reason.slice(0, 500),
            data: json(r.data),
          })),
        });
      } catch (err) {
        console.error(`[discovery-queue] rejets de ${label} non enregistrés :`, err instanceof Error ? err.message : err);
      }
    }
    try {
      await refreshJobCounters(job.id);
    } catch (err) {
      console.error(`[discovery-queue] compteurs non recalculés (rattrapés à la finalisation) :`, err instanceof Error ? err.message : err);
    }
    if (search.quotaError) {
      try {
        await stopForQuota(job.id, job.workspaceId, search.quotaError, now());
      } catch (err) {
        console.error(`[discovery-queue] arrêt pour quota non enregistré (la ville suivante le refera) :`, err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    await chain;
    if (lost) return; // la ville est à un autre serveur : rien à écrire ici
    // Conditionnel (jeton) : une ville déjà terminée (DONE / CANCELLED) ou reprise ailleurs n'est jamais touchée
    if (err instanceof CancelledError) {
      await prisma.discoveryTask.updateMany({ where: own, data: { status: "CANCELLED", lockedUntil: null, finishedAt: now() } });
    } else {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      // Ville avec des résultats payés : 2 essais de plus avant l'échec (ses résultats ne sont jamais perdus pour une panne)
      const retry = isTransient(msg) && task.attempts < (paid ? MAX_TASK_ATTEMPTS + 2 : MAX_TASK_ATTEMPTS);
      console.error(`[discovery-queue] ${label} (essai ${task.attempts}) : ${msg}${retry ? " — nouvel essai plus tard" : ""}`);
      await prisma.discoveryTask.updateMany({
        where: own,
        data: retry
          ? { status: "PENDING", error: msg, lockedUntil: null, availableAt: new Date(now().getTime() + 30_000 * task.attempts) }
          : { status: "FAILED", error: msg, lockedUntil: null, finishedAt: now() },
      });
    }
  } finally {
    clearInterval(beat);
  }
  await finalizeJob(job.id, now());
}

/** Compteurs du travail = somme des villes terminées (recalculés : une ville reprise n'est jamais comptée deux fois). */
async function refreshJobCounters(jobId: string) {
  const tasks = await prisma.discoveryTask.findMany({
    where: { jobId, status: { in: ["DONE", "CANCELLED"] } },
    select: { stats: true },
  });
  let found = 0, created = 0, known = 0, rejected = 0;
  for (const t of tasks) {
    const st = (t.stats ?? {}) as TaskStats;
    found += st.found ?? 0;
    created += st.created ?? 0;
    known += (st.known ?? 0) + (st.reused ?? 0);
    rejected += st.rejected ?? 0;
  }
  await prisma.discoveryJob.update({ where: { id: jobId }, data: { foundCount: found, newCount: created, knownCount: known, filteredOut: rejected } });
}

/** Clé refusée ou crédits épuisés : toutes les villes suivantes échoueraient (et coûteraient un appel chacune). */
async function stopForQuota(jobId: string, workspaceId: string, message: string, at: Date) {
  // Une seule fois (deux villes ou deux serveurs qui tombent sur le refus en même temps : un seul arrêt, un seul journal)
  const set = await prisma.discoveryJob.updateMany({ where: { id: jobId, error: null }, data: { error: message } });
  if (set.count === 0) return;
  // Les villes qui ont déjà des résultats payés sont encore enregistrées (sans nouvelle recherche)
  await dropUnpaidPending(jobId, "CANCELLED", at, message);
  await logActivity({
    workspaceId,
    action: "discovery_error",
    type: "error",
    title: "Découverte arrêtée : Google Maps refuse les recherches",
    details: message,
    metadata: { jobId },
  });
}

/** Villes « RUNNING » dont le bail a expiré (redémarrage, déploiement) : remises dans la file, ou en échec après 3 tentatives. */
export async function recoverStale(at: Date = new Date()): Promise<number> {
  // Ville sans résultat payé : échec au 3e essai. Ville avec des résultats payés : 2 essais de plus (ils sont alors
  // seulement enregistrés, sans nouvelle recherche), pour ne jamais les perdre à cause de deux déploiements de suite
  const failedUnpaid = await prisma.discoveryTask.updateMany({
    where: { status: "RUNNING", lockedUntil: { lt: at }, attempts: { gte: MAX_TASK_ATTEMPTS }, raw: { equals: Prisma.DbNull } },
    data: { status: "FAILED", error: "Interrompue plusieurs fois (redémarrages du serveur)", lockedUntil: null, finishedAt: at },
  });
  const failedPaid = await prisma.discoveryTask.updateMany({
    where: { status: "RUNNING", lockedUntil: { lt: at }, attempts: { gte: MAX_TASK_ATTEMPTS + 2 } },
    data: { status: "FAILED", error: "Interrompue plusieurs fois (redémarrages du serveur)", lockedUntil: null, finishedAt: at },
  });
  const failed = { count: failedUnpaid.count + failedPaid.count };
  const resumed = await prisma.discoveryTask.updateMany({
    where: { status: "RUNNING", lockedUntil: { lt: at } },
    data: { status: "PENDING", lockedUntil: null, availableAt: at },
  });
  if (resumed.count || failed.count) console.log(`[discovery-queue] reprise après arrêt : ${resumed.count} ville(s) remise(s) dans la file, ${failed.count} en échec`);
  // Finalisation interrompue (bail expiré) : reprise (rattachement idempotent)
  const stuck = await prisma.discoveryJob.findMany({
    where: { status: { in: ["FINALIZING", "CANCELLING"] } },
    select: { id: true },
  });
  for (const j of stuck) await finalizeJob(j.id, at);
  return resumed.count;
}

// ─── Fin du travail ───

/** Termine le travail s'il ne reste plus de ville à chercher. Idempotent, protégé par un bail. */
export async function finalizeJob(jobId: string, at: Date = new Date()): Promise<void> {
  const job = await prisma.discoveryJob.findUnique({ where: { id: jobId } });
  if (!job) return;
  if (job.status === "FINALIZING") {
    if (job.lockedUntil && new Date(job.lockedUntil) > at) return; // une autre boucle finalise
  } else if (job.status !== "RUNNING" && job.status !== "CANCELLING") {
    return;
  }
  // Arrêt, ou crédits refusés : les villes qui n'ont rien payé ne comptent plus
  const stopping = job.status === "CANCELLING" || job.cancelRequested || !!job.error;
  const running = await prisma.discoveryTask.count({ where: { jobId, status: "RUNNING" } });
  const pending = await prisma.discoveryTask.count({ where: { jobId, status: "PENDING" } });
  if (running > 0) return;
  if (!stopping && pending > 0) {
    // Finalisation reprise (redémarrage) alors qu'une ville attend encore : la file la reprend
    if (job.status === "FINALIZING") await handBack(jobId, job);
    return;
  }
  // Arrêt : les villes qui n'ont rien payé sont annulées ; une ville avec des résultats payés est d'abord enregistrée
  if (pending > 0 && (await dropUnpaidPending(jobId, "CANCELLED", at)) > 0) {
    if (job.status === "FINALIZING") await handBack(jobId, job); // finalisation interrompue : la file reprend la ville
    return;
  }

  const won = await prisma.discoveryJob.updateMany({
    where: { id: jobId, status: job.status, ...(job.status === "FINALIZING" ? { lockedUntil: { lt: at } } : {}) },
    data: { status: "FINALIZING", phase: "Finalisation…", lockedUntil: new Date(at.getTime() + FINALIZE_LEASE_MS) },
  });
  if (won.count === 0) return;
  try {
    // Une ville prise (ou remise dans la file avec des résultats payés) pendant le comptage : on rend la main
    const claimedMeanwhile = await prisma.discoveryTask.count({ where: { jobId, OR: [{ status: "RUNNING" }, { status: "PENDING", ...(stopping ? { raw: { not: Prisma.DbNull } } : {}) }] } });
    if (claimedMeanwhile > 0) {
      await handBack(jobId, job);
      return;
    }
    // Compteurs recalculés depuis les villes (un recalcul manqué après une ville est rattrapé ici)
    await refreshJobCounters(jobId);
    const fresh = await prisma.discoveryJob.findUnique({ where: { id: jobId } });
    if (fresh) Object.assign(job, { foundCount: fresh.foundCount, newCount: fresh.newCount, knownCount: fresh.knownCount, filteredOut: fresh.filteredOut, error: fresh.error, cancelRequested: fresh.cancelRequested, result: fresh.result });
    // Crédits refusés sur la dernière ville sans que l'arrêt ait pu être noté : motif retrouvé dans ses stats
    if (!job.error) {
      const finished = (await prisma.discoveryTask.findMany({ where: { jobId, status: { in: ["DONE", "CANCELLED"] } }, select: { stats: true, finishedAt: true } }))
        .sort((a, b) => new Date(b.finishedAt ?? 0).getTime() - new Date(a.finishedAt ?? 0).getTime());
      const quota = ((finished[0]?.stats ?? {}) as TaskStats).quotaError;
      if (quota) {
        job.error = quota;
        await prisma.discoveryJob.update({ where: { id: jobId }, data: { error: quota } });
      }
    }
    const cancelled = !job.error && (job.cancelRequested || (await prisma.discoveryTask.count({ where: { jobId, status: "CANCELLED" } })) > 0);
    // Aucune ville réussie et au moins une en échec : le travail a échoué (pas « terminé » avec 0 résultat)
    let error = job.error;
    if (!error && !cancelled && (await prisma.discoveryTask.count({ where: { jobId, status: "DONE" } })) === 0) {
      const failed = await prisma.discoveryTask.findFirst({ where: { jobId, status: "FAILED" }, orderBy: { ord: "asc" }, select: { error: true } });
      if (failed) {
        error = `Aucune ville n'a pu être cherchée : ${failed.error || "erreur inconnue"}`.slice(0, 500);
        await prisma.discoveryJob.update({ where: { id: jobId }, data: { error } });
      }
    }

    const { result, log } = job.kind === "benchmark" ? await finalizeBenchmark({ ...job, error }) : await finalizeDiscovery({ ...job, error }, cancelled);
    // « Arrêter » cliqué pendant la finalisation
    const late = !cancelled && !error && ((await prisma.discoveryJob.findUnique({ where: { id: jobId }, select: { cancelRequested: true } }))?.cancelRequested ?? false);
    if (late && job.kind === "discover") {
      Object.assign(result, { cancelled: true, message: `Recherche arrêtée (${(result as { new?: number }).new ?? job.newCount} nouveaux trouvés avant l'arrêt)` });
      Object.assign(log, { type: "warning", title: "Découverte arrêtée" });
    }
    // Fin conditionnelle : si une autre finalisation (reprise après une panne, autre serveur) a déjà terminé
    // le travail, celle-ci ne réécrit rien et ne note rien au journal
    const ended = await prisma.discoveryJob.updateMany({
      where: { id: jobId, status: "FINALIZING" },
      data: {
        status: error ? "FAILED" : cancelled || late ? "CANCELLED" : "DONE",
        result: json(result),
        finishedAt: new Date(),
        lockedUntil: null,
        current: null,
        phase: null,
      },
    });
    state().cancelled.delete(jobId);
    // Journal écrit une seule fois, par la finalisation qui termine vraiment le travail
    if (ended.count === 1) await logActivity(log);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error(`[discovery-queue] finalisation de ${jobId} en échec : ${msg}`);
    if (isTransient(msg)) {
      // Nouvel essai à la prochaine minute (bail raccourci)
      await prisma.discoveryJob.update({ where: { id: jobId }, data: { lockedUntil: new Date(at.getTime() + 60_000) } });
    } else {
      await prisma.discoveryJob.update({
        where: { id: jobId },
        data: { status: "FAILED", error: `Finalisation impossible : ${msg}`, finishedAt: new Date(), lockedUntil: null, phase: null },
      });
      state().cancelled.delete(jobId);
    }
  }
}

type JobRow = NonNullable<Awaited<ReturnType<typeof prisma.discoveryJob.findUnique>>>;
type TaskStats = {
  quotaError?: string;
  found?: number; created?: number; known?: number; reused?: number; rejected?: number; records?: number; avoided?: number; skipped?: number;
  drops?: Record<string, number>; queries?: QueryStat[]; errors?: string[];
  kept?: Pick<KeptSummary, "name" | "city" | "searchCity" | "phone" | "website" | "placeId">[];
};

function aggregate(tasks: { stats: unknown }[]) {
  const t = { queriesAttempted: 0, queriesWithResults: 0, queriesFailed: 0, queriesSkipped: 0, records: 0, avoided: 0, placesBought: 0, errors: [] as string[], drops: {} as Record<string, number> };
  for (const row of tasks) {
    const st = (row.stats ?? {}) as TaskStats;
    for (const q of st.queries ?? []) {
      t.placesBought += q.placesBought ?? 0;
      if (q.kind === "places") continue; // passe Google seule d'une recherche en mémoire : pas une recherche Google Maps de plus
      t.queriesAttempted++;
      if (q.error) { t.queriesFailed++; t.errors.push(`${q.query}: ${q.error}`); }
      else if (q.received > 0) t.queriesWithResults++;
    }
    t.queriesSkipped += st.skipped ?? 0;
    t.records += st.records ?? 0;
    t.avoided += st.avoided ?? 0;
    t.errors.push(...(st.errors ?? []));
    for (const [k, v] of Object.entries(st.drops ?? {})) t.drops[k] = (t.drops[k] ?? 0) + v;
  }
  return t;
}

/** Prospects déjà connus qu'une nouvelle campagne peut prendre : jamais contactés et dans aucune autre campagne. */
export async function eligibleKnown(workspaceId: string, campaignId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const free = await prisma.prospect.findMany({
    where: { id: { in: ids }, workspaceId, archivedAt: null, status: { in: ["NEW", "ENRICHED"] } },
    select: { id: true },
  });
  const contacts = await prisma.campaignContact.findMany({
    where: { prospectId: { in: free.map((p) => p.id) } },
    select: { prospectId: true, campaignId: true },
  });
  const elsewhere = new Set(contacts.filter((c) => c.campaignId !== campaignId).map((c) => c.prospectId));
  return free.map((p) => p.id).filter((id) => !elsewhere.has(id));
}

/**
 * Compteur mensuel : une seule écriture en base qui ne touche QUE subscription.discoveriesUsedThisMonth et
 * currentPeriodStart (avant : tout le JSON des paramètres relu puis réécrit, et un enregistrement des Paramètres
 * fait au même moment était perdu). Nouveau mois (AAAA-MM, UTC) : le compteur repart de zéro.
 */
async function incrementDiscoveryUsage(workspaceId: string, count: number) {
  try {
    const now = new Date();
    const nowIso = now.toISOString();
    const month = nowIso.slice(0, 7);
    await prisma.$executeRaw`
      UPDATE "app_settings" SET
        "data" = jsonb_set(
          COALESCE("data", '{}'::jsonb), '{subscription}',
          COALESCE("data"->'subscription', '{}'::jsonb) || CASE
            WHEN COALESCE(substring("data"->'subscription'->>'currentPeriodStart' from 1 for 7), '') = ${month}
              THEN jsonb_build_object('discoveriesUsedThisMonth',
                CASE WHEN ("data"->'subscription'->>'discoveriesUsedThisMonth') ~ '^[0-9]+([.][0-9]+)?$'
                  THEN floor(("data"->'subscription'->>'discoveriesUsedThisMonth')::numeric)::int ELSE 0 END + ${count}::int)
            ELSE jsonb_build_object('discoveriesUsedThisMonth', ${count}::int, 'currentPeriodStart', ${nowIso}::text)
          END
        ),
        "updatedAt" = NOW()
      WHERE "workspaceId" = ${workspaceId}`;
  } catch (err) {
    console.error("[discovery-queue] compteur mensuel non mis à jour :", err instanceof Error ? err.message : err); // compteur indicatif
  }
}

type Finalized = { result: Record<string, unknown>; log: LogActivityParams };

async function finalizeDiscovery(job: JobRow, cancelled: boolean): Promise<Finalized> {
  const settings = job.settings as unknown as JobSettings;
  const links = await prisma.discoveryJobProspect.findMany({ where: { jobId: job.id }, select: { prospectId: true, kind: true } });
  const linkedNew = links.filter((l) => l.kind === "NEW").map((l) => l.prospectId);
  // Nouveaux archivés ou supprimés depuis (pendant la découverte) : jamais remis dans une campagne
  const newIds = linkedNew.length
    ? (await prisma.prospect.findMany({ where: { id: { in: linkedNew }, workspaceId: job.workspaceId, archivedAt: null }, select: { id: true } })).map((p) => p.id)
    : [];
  // Filet : prospects créés par ce lot sans lien (ville tombée en échec juste après l'enregistrement)
  const orphans = await prisma.prospect.findMany({ where: { workspaceId: job.workspaceId, importBatchId: job.batchId, archivedAt: null }, select: { id: true } });
  let orphanCount = 0;
  for (const o of orphans) {
    if (newIds.includes(o.id) || links.some((l) => l.prospectId === o.id)) continue;
    newIds.push(o.id);
    orphanCount++;
  }
  const newTotal = job.newCount + orphanCount;
  const otherIds = links.filter((l) => l.kind !== "NEW").map((l) => l.prospectId);

  // Rattachement à la campagne : nouveaux prospects + prospects déjà connus encore libres. Déjà fait par une
  // finalisation précédente (reprise après une panne ou un redéploiement) : ses chiffres sont gardés, rien n'est
  // refait (sinon « 0 ajouté(s) » et « Ciblage par âge : 0 » au journal, et 0 enregistré comme résultat)
  const prior = (job.result ?? null) as { addedToCampaign?: number; attachedKnown?: number; ageMatched?: number | null } | null;
  let addedToCampaign = prior?.addedToCampaign ?? 0;
  let ageMatched: number | null = prior?.ageMatched ?? null;
  let attachedKnown = prior?.attachedKnown ?? 0;
  if (prior?.addedToCampaign == null && job.campaignId && (newIds.length || otherIds.length)) {
    const campaign = await prisma.campaign.findFirst({
      where: { id: job.campaignId, workspaceId: job.workspaceId },
      select: { id: true, number: true, name: true },
    });
    if (!campaign) {
      await logActivity({
        workspaceId: job.workspaceId,
        action: "discovery_error",
        type: "error",
        title: "Découverte : campagne introuvable",
        details: "Les prospects trouvés n'ont pas pu être ajoutés à la campagne choisie (supprimée ?)",
        metadata: { campaign_id: job.campaignId, batch_id: job.batchId, jobId: job.id },
      });
    } else {
      const known = await eligibleKnown(job.workspaceId, campaign.id, otherIds);
      const ids = [...new Set([...newIds, ...known])];
      attachedKnown = known.length;
      if (ids.length) {
        if (settings.companyAge) {
          await prisma.discoveryJob.update({ where: { id: job.id }, data: { phase: `Recherche de l'année de ${ids.length} prospect(s)…` } });
          let stopAge = false;
          const res = await runAgeTargetingForBatch({
            workspaceId: job.workspaceId,
            batchId: job.batchId,
            campaignId: campaign.id,
            companyAge: settings.companyAge,
            prospectIds: ids,
            // Arrêt demandé : pas de nouvelle recherche d'année, seulement les âges déjà connus
            isCancelled: () => cancelled || job.cancelRequested || stopAge || state().cancelled.has(job.id),
            // Après chaque lot (recherches d'année parfois longues) : bail de la finalisation prolongé (un autre serveur
            // ne la recommence pas) et « Arrêter » cliqué sur un autre serveur relu en base
            onProgress: async () => {
              try {
                const j = await prisma.discoveryJob.findUnique({ where: { id: job.id }, select: { cancelRequested: true } });
                if (j?.cancelRequested) stopAge = true;
                await prisma.discoveryJob.updateMany({ where: { id: job.id, status: "FINALIZING" }, data: { lockedUntil: new Date(Date.now() + FINALIZE_LEASE_MS) } });
              } catch { /* nouvel essai au prochain lot */ }
            },
          });
          addedToCampaign = res?.added ?? 0;
          ageMatched = res?.matched ?? null;
        } else {
          const { count } = await prisma.campaignContact.createMany({
            data: ids.map((prospectId) => ({ campaignId: campaign.id, prospectId })),
            skipDuplicates: true,
          });
          addedToCampaign = count;
        }
        // Rattachement noté comme fait (une seule fois, conditionnel) avant le journal
        const first = await prisma.discoveryJob.updateMany({
          where: { id: job.id, result: { equals: Prisma.DbNull } },
          data: { result: json({ addedToCampaign, attachedKnown, ageMatched }) },
        });
        if (first.count === 1) await logActivity({
          workspaceId: job.workspaceId,
          action: "campaign_contacts_added",
          type: "success",
          title: `Découverte : ${addedToCampaign} prospect(s) ajouté(s) à la campagne`,
          details: `#${campaign.number} ${campaign.name} — ${newIds.length} nouveau(x), ${known.length} déjà connu(s) encore libre(s)`,
          relatedEntityType: "campaign",
          relatedEntityId: campaign.id,
          importBatchId: job.batchId,
          metadata: { campaign_id: campaign.id, batch_id: job.batchId, jobId: job.id, added: addedToCampaign, new: newIds.length, known: known.length },
        });
      }
    }
  }

  // Compteur mensuel : réclamé une seule fois (conditionnel), même si deux finalisations se croisent
  if (!job.usageCounted && newTotal > 0) {
    const claim = await prisma.discoveryJob.updateMany({ where: { id: job.id, usageCounted: false }, data: { usageCounted: true } });
    if (claim.count === 1) await incrementDiscoveryUsage(job.workspaceId, newTotal);
  }

  const tasks = await prisma.discoveryTask.findMany({ where: { jobId: job.id }, orderBy: { ord: "asc" }, select: { city: true, status: true, stats: true } });
  const agg = aggregate(tasks);
  const reused = links.filter((l) => l.kind === "REUSED").length;
  const known = links.filter((l) => l.kind === "KNOWN").length;
  const cityLabel = settings.targetCities.length === 1 ? settings.targetCities[0] : `${settings.targetCities.length} villes`;
  // Recherche Google des zones desservies en échec (clé expirée…) : signalé dans le bilan, pas seulement dans le journal
  const placesFailure = agg.errors.find((e) => e.startsWith("Recherche Google (zones desservies)"));
  const warning = [
    job.foundCount === 0 && agg.queriesFailed > 0 ? `${agg.queriesFailed}/${agg.queriesAttempted} recherche(s) Google Maps en échec. ${agg.errors[0] ?? ""}`.trim() : null,
    placesFailure ? `${placesFailure.replace(/^Recherche Google \(zones desservies\) : /, "Entreprises sans adresse non cherchées : ")}` : null,
  ].filter(Boolean).join(" · ") || undefined;

  const log: LogActivityParams = {
    workspaceId: job.workspaceId,
    action: "discovery_completed",
    type: job.error ? "error" : cancelled || placesFailure ? "warning" : newTotal > 0 ? "success" : "info",
    title: job.error ? "Découverte arrêtée (Google Maps refuse les recherches)" : cancelled ? "Découverte arrêtée" : "Découverte terminée",
    details: `${newTotal} nouveaux prospects, ${known + reused} déjà connus, ${job.filteredOut} rejetés sur ${job.foundCount} entreprises (${cityLabel})`,
    importBatchId: newTotal > 0 ? job.batchId : undefined,
    metadata: {
      jobId: job.id,
      prospects_created: newTotal,
      total_found: job.foundCount,
      known,
      reused,
      rejected: job.filteredOut,
      queries_attempted: agg.queriesAttempted,
      queries_failed: agg.queriesFailed,
      queries_skipped: agg.queriesSkipped,
      queries_avoided: agg.avoided,
      results_billed: agg.records,
      service_area_bought: agg.placesBought,
      estimated_cost_usd: Math.round(agg.records * PRICE_PER_RESULT * 100) / 100,
      errors: agg.errors.slice(0, 5),
      cities: settings.targetCities.length,
      added_terms: settings.addedTerms,
      cancelled,
      error: job.error,
      campaign_id: job.campaignId,
      added_to_campaign: addedToCampaign,
      attached_known: attachedKnown,
      filter_drops: agg.drops,
    },
  };

  const result = {
    message: cancelled ? `Recherche arrêtée (${newTotal} nouveaux trouvés avant l'arrêt)` : `Découverte terminée (${cityLabel})`,
    jobId: job.id,
    total: job.foundCount,
    found: job.foundCount,
    new: newTotal,
    known,
    reused,
    rejected: job.filteredOut,
    target: job.target,
    rounds: 1,
    cancelled,
    error: job.error,
    addedToCampaign,
    attachedKnown,
    ageMatched,
    batchId: newTotal > 0 ? job.batchId : null,
    companyAge: settings.companyAge ?? null,
    addedTerms: settings.addedTerms,
    resultsBilled: agg.records,
    estimatedCost: Math.round(agg.records * PRICE_PER_RESULT * 100) / 100,
    cities: tasks.map((t) => ({ city: t.city, status: t.status, created: ((t.stats ?? {}) as TaskStats).created ?? 0, known: ((t.stats ?? {}) as TaskStats).known ?? 0, rejected: ((t.stats ?? {}) as TaskStats).rejected ?? 0 })),
    diagnostics: {
      queriesAttempted: agg.queriesAttempted,
      queriesWithResults: agg.queriesWithResults,
      queriesFailed: agg.queriesFailed,
      queriesSkipped: agg.queriesSkipped,
      queriesAvoided: agg.avoided,
      errors: agg.errors.slice(0, 20),
      drops: agg.drops,
    },
    warning,
  };
  return { result, log };
}

// ─── Banc d'essai : comparaison avant / après ───

type GroundTruthCompany = { name: string; municipality: string; phones: string[]; site: string | null; inCity: boolean; within30km: boolean };
const GROUND_TRUTH: Record<string, GroundTruthCompany[]> = {
  "toiture-drummondville": (groundTruthData as { companies: GroundTruthCompany[] }).companies,
};

const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const LEGAL = new Set(["inc", "ltee", "ltd", "enr", "senc", "quebec", "les", "le", "la", "de", "du", "des", "et", "the", "and", "toitures", "toiture", "couvreur", "couvreurs", "roofing"]);
const nameTokens = (n: string) => fold(n).replace(/\(.*?\)/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !LEGAL.has(w) && !/^\d+$/.test(w));
const digits = (p?: string | null) => (p || "").replace(/\D/g, "").slice(-10);
const domain = (u?: string | null) => {
  const m = fold(u || "").match(/([a-z0-9-]+\.)+[a-z]{2,}/);
  return m ? m[0].replace(/^www\./, "") : null;
};

/** Une entreprise de la liste de référence est-elle parmi les résultats gardés ? (téléphone, site ou nom) */
export function matchesGroundTruth(gt: GroundTruthCompany, kept: { name: string; phone?: string; website?: string }[]): boolean {
  const gtTokens = nameTokens(gt.name);
  return kept.some((k) => {
    const ph = digits(k.phone);
    if (ph.length === 10 && gt.phones.includes(ph)) return true;
    const d = domain(k.website);
    if (d && gt.site && d === gt.site) return true;
    const kt = nameTokens(k.name);
    if (!gtTokens.length || !kt.length) return false;
    const common = gtTokens.filter((w) => kt.includes(w)).length;
    return common / Math.min(gtTokens.length, kt.length) >= 0.75;
  });
}

function summarizeSide(stats: TaskStats | null | undefined, pair: BenchmarkPair) {
  if (!stats) return null;
  const kept = stats.kept ?? [];
  const city = fold(pair.city);
  const out: Record<string, unknown> = {
    queries: (stats.queries ?? []).length,
    neighbourQueries: (stats.queries ?? []).filter((q) => q.kind === "neighbour").length,
    pagesBeyondFirst: (stats.queries ?? []).reduce((n, q) => n + Math.max(0, (q.pages ?? 1) - 1), 0),
    results: stats.records ?? 0,
    cost: Math.round((stats.records ?? 0) * PRICE_PER_RESULT * 100) / 100,
    found: stats.found ?? 0,
    kept: kept.length,
    keptInCity: kept.filter((k) => fold(k.searchCity || k.city || "") === city).length,
    rejected: stats.drops ?? {},
    avoided: stats.avoided ?? 0,
  };
  if (pair.groundTruth && GROUND_TRUTH[pair.groundTruth]) {
    const gt = GROUND_TRUTH[pair.groundTruth];
    const hit = gt.filter((g) => matchesGroundTruth(g, kept));
    out.groundTruth = {
      inCity: { expected: gt.filter((g) => g.inCity).length, found: hit.filter((g) => g.inCity).length },
      within30km: { expected: gt.filter((g) => g.within30km).length, found: hit.filter((g) => g.within30km).length },
      missing: gt.filter((g) => !hit.includes(g)).map((g) => `${g.name} (${g.municipality})`),
    };
  }
  return out;
}

/** Tableau avant / après du banc d'essai (pur : testable sans base). */
export function summarizeBenchmark(pairs: BenchmarkPair[], tasks: { ord: number; status: string; stats: unknown; error?: string | null }[]) {
  const rows = pairs.map((pair, i) => {
    const side = (ord: number) => {
      const t = tasks.find((x) => x.ord === ord);
      return { status: t?.status ?? "PENDING", error: t?.error ?? null, ...(summarizeSide(t?.stats as TaskStats, pair) ?? {}) };
    };
    return {
      label: pair.label,
      city: pair.city,
      keywords: pair.keywords,
      addedTerms: pair.addedTerms ?? [],
      expected: pair.expected ?? null,
      before: pair.before ?? null,
      avant: side(i * 2 + 1),
      apres: side(i * 2),
    };
  });
  const cost = rows.reduce((s, r) => s + (Number((r.apres as { cost?: number }).cost) || 0) + (Number((r.avant as { cost?: number }).cost) || 0), 0);
  return { pairs: rows, totalCost: Math.round(cost * 100) / 100, pricePerResult: PRICE_PER_RESULT };
}

async function finalizeBenchmark(job: JobRow): Promise<Finalized> {
  const settings = job.settings as unknown as JobSettings;
  const tasks = await prisma.discoveryTask.findMany({ where: { jobId: job.id }, orderBy: { ord: "asc" }, select: { ord: true, status: true, stats: true, error: true } });
  const summary = summarizeBenchmark(settings.pairs ?? [], tasks);
  const first = summary.pairs[0];
  const gtA = (first?.apres as { groundTruth?: { inCity: { found: number; expected: number } } })?.groundTruth;
  const gtB = (first?.avant as { groundTruth?: { inCity: { found: number; expected: number } } })?.groundTruth;
  const log: LogActivityParams = {
    workspaceId: job.workspaceId,
    action: "discovery_benchmark_completed",
    type: job.error ? "error" : "success",
    title: "Banc d'essai de la découverte terminé",
    details: gtA && gtB
      ? `${first.label} : ${gtB.inCity.found} → ${gtA.inCity.found} des ${gtA.inCity.expected} entreprises de la liste de référence dans la ville. Coût : ${summary.totalCost.toFixed(2)} $ US`
      : `Coût : ${summary.totalCost.toFixed(2)} $ US`,
    metadata: { jobId: job.id, totalCost: summary.totalCost, error: job.error },
  };
  return { result: { ...summary, error: job.error, finishedAt: new Date().toISOString() }, log };
}

// ─── Ménage (au plus une fois par heure) ───

async function cleanupOld(at: Date): Promise<void> {
  const s = state();
  if (at.getTime() - s.lastCleanup < 3600_000) return;
  s.lastCleanup = at.getTime();
  try {
    await prisma.discoveryTask.updateMany({
      where: { finishedAt: { lt: new Date(at.getTime() - RAW_KEEP_DAYS * 86400_000) }, raw: { not: Prisma.DbNull } },
      data: { raw: Prisma.DbNull },
    });
    await prisma.discoveryRejection.deleteMany({
      where: { createdAt: { lt: new Date(at.getTime() - REJECTION_KEEP_DAYS * 86400_000) }, rescuedAt: null },
    });
  } catch (err) {
    console.error("[discovery-queue] ménage en échec :", err instanceof Error ? err.message : err);
  }
}
