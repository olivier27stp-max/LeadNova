/**
 * File d'enrichissement persistante (Prisma simulé, travail d'enrichissement simulé).
 * Vérifie : toute la sélection est traitée, en parallèle ; reprise après un redémarrage ; nouvel essai
 * sur erreur passagère ; arrêt ; ajout à un enrichissement en cours ; avancement lu en base.
 * Run with: npx tsx tests/enrichment-queue.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import {
  cancelEnrichment,
  enqueueEnrichment,
  EnrichConflictError,
  getEnrichmentProgress,
  LEASE_MS,
  recoverStaleItems,
  runWorker,
  setEnrichmentProcessor,
  type ItemOutcome,
} from "../src/lib/enrichment-queue";

const db = installFakePrisma();

function reset(n = 5, workspaceId = "ws") {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.prospect = Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`, workspaceId, companyName: `Entreprise ${i + 1}`, archivedAt: null,
  }));
  db._tables.prospect.push({ id: "pX", workspaceId: "autre", companyName: "Autre compte", archivedAt: null });
}
const items = () => db._tables.enrichmentJobItem ?? [];
const byStatus = (s: string) => items().filter((i) => i.status === s).length;
const job = () => (db._tables.enrichmentJob ?? [])[0];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 2000) {
  for (const end = Date.now() + ms; !cond(); await sleep(5)) if (Date.now() > end) throw new Error(`attente dépassée : ${what}`);
}

test("toute la sélection est enrichie (109 prospects), jamais un seul", async () => {
  reset(109);
  const done: string[] = [];
  setEnrichmentProcessor(async (_k, id) => { done.push(id); return "ENRICHED"; });
  const r = await enqueueEnrichment({ workspaceId: "ws", prospectIds: db._tables.prospect.map((p) => p.id as string), start: false });
  assert.equal(r.added, 109, "le prospect d'un autre compte est ignoré");
  await runWorker();
  assert.equal(done.length, 109);
  assert.equal(new Set(done).size, 109, "aucun prospect traité deux fois");
  assert.equal(byStatus("ENRICHED"), 109);
  assert.equal(job().status, "DONE");
  const log = (db._tables.activityLog ?? []).find((l) => l.action === "enrichment_completed");
  assert.equal(log?.workspaceId, "ws");
  assert.match(String(log?.details), /109 prospects enrichis sur 109/);
});

test("plusieurs prospects en parallèle (3 par défaut)", async () => {
  reset(9);
  let active = 0, peak = 0;
  setEnrichmentProcessor(async () => { active++; peak = Math.max(peak, active); await sleep(5); active--; return "NO_DATA"; });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: db._tables.prospect.map((p) => p.id as string), start: false });
  await runWorker();
  assert.equal(peak, 3);
  assert.equal(byStatus("NO_DATA"), 9);
});

test("redémarrage du serveur en plein travail : le prospect abandonné est repris, rien n'est perdu", async () => {
  reset(4);
  setEnrichmentProcessor(async () => "ENRICHED");
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2", "p3", "p4"], start: false });
  // Simule un serveur tué : p1 et p2 étaient « RUNNING » avec un bail
  const t0 = new Date();
  for (const it of items().slice(0, 2)) Object.assign(it, { status: "RUNNING", attempts: 1, lockedUntil: new Date(t0.getTime() + LEASE_MS) });
  // Avant l'expiration du bail (l'autre conteneur travaille peut-être encore) : on n'y touche pas
  assert.equal(await recoverStaleItems(t0), 0);
  // Nouveau serveur, bail expiré : reprise
  await runWorker({ now: () => new Date(t0.getTime() + LEASE_MS + 1000) });
  assert.equal(byStatus("ENRICHED"), 4);
  assert.equal(job().status, "DONE");
});

test("erreur passagère (réseau) : nouvel essai plus tard ; erreur définitive : échec sans bloquer la file", async () => {
  reset(3);
  const calls: Record<string, number> = {};
  setEnrichmentProcessor(async (_k, id): Promise<ItemOutcome> => {
    calls[id] = (calls[id] ?? 0) + 1;
    if (id === "p1" && calls[id] === 1) throw new Error("fetch failed: ECONNRESET");
    if (id === "p2") throw new Error("Données invalides");
    return "ENRICHED";
  });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2", "p3"], start: false });
  const t0 = Date.now();
  await runWorker({ now: () => new Date(t0) });
  assert.equal(items().find((i) => i.prospectId === "p1")?.status, "PENDING", "p1 attend son nouvel essai");
  assert.equal(items().find((i) => i.prospectId === "p2")?.status, "FAILED");
  assert.equal(items().find((i) => i.prospectId === "p3")?.status, "ENRICHED");
  assert.equal(job().status, "RUNNING", "pas terminé tant que p1 attend");
  await runWorker({ now: () => new Date(t0 + 60_000) });
  assert.equal(items().find((i) => i.prospectId === "p1")?.status, "ENRICHED");
  assert.equal(calls.p1, 2);
  assert.equal(job().status, "DONE");
});

test("erreur passagère qui se répète : 3 tentatives au maximum, puis échec", async () => {
  reset(1);
  let n = 0;
  setEnrichmentProcessor(async () => { n++; throw new Error("Can't reach database server"); });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) await runWorker({ now: () => new Date(t0 + i * 120_000) });
  assert.equal(n, 3);
  assert.equal(items()[0].status, "FAILED");
  assert.equal(job().status, "DONE");
});

test("Arrêter : le reste n'est pas traité, le travail est noté « arrêté »", async () => {
  reset(10);
  let count = 0;
  setEnrichmentProcessor(async () => {
    count++;
    if (count === 2) await cancelEnrichment("ws");
    return "ENRICHED";
  });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: db._tables.prospect.map((p) => p.id as string), start: false });
  await runWorker();
  assert.ok(count <= 4, `traités après l'arrêt : ${count}`);
  assert.equal(byStatus("PENDING") + byStatus("RUNNING"), 0);
  assert.ok(byStatus("CANCELLED") >= 6);
  assert.equal(job().status, "CANCELLED");
  assert.equal((await getEnrichmentProgress("ws")).status, "cancelled");
});

test("Arrêter : le prospect en cours reçoit l'arrêt et le garde après la fin du travail (plus de recherche payée en arrière-plan)", async () => {
  reset(1);
  let shouldStop: (() => boolean) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  setEnrichmentProcessor(async (_k, _id, stop) => { shouldStop = stop; await gate; return "ENRICHED"; });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  const worker = runWorker();
  try {
    await waitFor(() => shouldStop !== undefined, "le travail reçoit la fonction d'arrêt");
    assert.equal(shouldStop!(), false, "pas encore arrêté");
    await cancelEnrichment("ws");
    await worker; // le prospect est abandonné (CANCELLED), le travail est terminé
    assert.equal(job().status, "CANCELLED");
    assert.equal(shouldStop!(), true, "le travail abandonné voit toujours l'arrêt (verrou en mémoire)");
  } finally {
    release();
    await cancelEnrichment("ws").catch(() => false);
    await worker;
  }
});

test("délai dépassé : le travail laissé en arrière-plan n'envoie plus de recherche payée", async () => {
  reset(1);
  let shouldStop: (() => boolean) | undefined;
  setEnrichmentProcessor(async (_k, _id, stop) => { shouldStop = stop; throw new Error("Enrichment timeout (90s)"); });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  await runWorker();
  assert.equal(items()[0].status, "PENDING", "nouvel essai plus tard");
  assert.equal(shouldStop!(), true, "l'ancien travail ne paie plus rien");
});

test("Arrêter sur un autre serveur : relu en base, le prospect en cours ici reçoit l'arrêt", async () => {
  reset(2);
  let shouldStop: (() => boolean) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  setEnrichmentProcessor(async (_k, _id, stop) => { shouldStop = stop; await gate; return "ENRICHED"; });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2"], start: false });
  const worker = runWorker({ watchMs: 30 });
  try {
    await waitFor(() => shouldStop !== undefined, "le travail reçoit la fonction d'arrêt");
    // L'autre serveur a seulement écrit en base (rien dans la mémoire de celui-ci)
    job().status = "CANCELLING";
    for (const it of items()) if (it.status === "PENDING") it.status = "CANCELLED";
    await worker;
    assert.equal(shouldStop!(), true);
    assert.equal(byStatus("RUNNING") + byStatus("PENDING"), 0);
    assert.equal(job().status, "CANCELLED");
  } finally {
    release();
    await worker;
  }
});

test("nouvelle sélection pendant un enrichissement : ajoutée (pas d'erreur), sans doublon", async () => {
  reset(6);
  setEnrichmentProcessor(async () => "ENRICHED");
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2", "p3"], start: false });
  const r = await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p3", "p4", "p5"], start: false });
  assert.equal(r.appended, true);
  assert.equal(r.added, 2);
  assert.equal(r.total, 5);
  assert.equal((db._tables.enrichmentJob ?? []).length, 1);
  await runWorker();
  assert.equal(byStatus("ENRICHED"), 5);
  // Un approfondissement pendant un enrichissement : refusé clairement
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p6"], start: false });
  await assert.rejects(enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], kind: "deep", start: false }), EnrichConflictError);
});

test("avancement lu en base (survit aux changements de page et aux redémarrages)", async () => {
  reset(4);
  setEnrichmentProcessor(async (_k, id) => (id === "p2" ? "NO_DATA" : "ENRICHED"));
  assert.equal((await getEnrichmentProgress("ws")).status, "idle");
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2", "p3", "p4"], start: false });
  const mid = await getEnrichmentProgress("ws");
  assert.equal(mid.status, "running");
  assert.equal(mid.target, 4);
  assert.equal(mid.pending, 4);
  await runWorker();
  const end = await getEnrichmentProgress("ws");
  assert.deepEqual([end.status, end.target, end.enriched, end.noData, end.failed], ["done", 4, 3, 1, 0]);
  assert.equal((await getEnrichmentProgress("autre")).status, "idle", "isolé par compte");
  assert.equal((await getEnrichmentProgress("ws", new Date(Date.now() + 60 * 60_000))).status, "idle", "terminé depuis longtemps : plus affiché");
});

test("approfondissement : le type est transmis au travail", async () => {
  reset(2);
  const kinds: string[] = [];
  setEnrichmentProcessor(async (k) => { kinds.push(k); return "ENRICHED"; });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2"], kind: "deep", start: false });
  await runWorker();
  assert.deepEqual(kinds, ["deep", "deep"]);
  assert.ok((db._tables.activityLog ?? []).some((l) => l.action === "deep_enrichment_completed"));
});

test("fin du travail : un prospect remis dans la file au mauvais moment (nouvel essai) ne la laisse jamais se terminer", async () => {
  reset(1);
  setEnrichmentProcessor(async () => "ENRICHED");
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  const it = items()[0];
  it.status = "RUNNING";
  // Entre deux lectures de la fin du travail, le prospect en cours repasse « en attente » (erreur passagère, nouvel essai)
  let flipped = false;
  db._after["enrichmentJobItem.count"] = (a) => {
    if (!flipped) { flipped = true; it.status = "PENDING"; void a; }
  };
  try {
    const { finalizeJob } = await import("../src/lib/enrichment-queue");
    await finalizeJob(job().id as string);
    assert.equal(job().status, "RUNNING", "encore un prospect à faire : le travail continue");
    it.status = "PENDING"; // le nouvel essai a eu lieu (avec ou sans lecture intermédiaire)
    await runWorker();
    assert.equal(it.status, "ENRICHED");
    assert.equal(job().status, "DONE");
  } finally {
    delete db._after["enrichmentJobItem.count"];
  }
});

test("nouvelle sélection au moment où l'enrichissement se termine (autre serveur) : elle attend la fin, rien ne reste en attente", async () => {
  reset(4);
  const done: string[] = [];
  setEnrichmentProcessor(async (_k, id) => { done.push(id); return "ENRICHED"; });
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1", "p2"], start: false });
  for (const it of items()) it.status = "ENRICHED"; // tout est fait, la fin du travail n'a pas encore eu lieu
  const { finalizeJob } = await import("../src/lib/enrichment-queue");
  // La nouvelle sélection a lu le travail « en cours » ; la fin du travail démarre à ce moment-là (autre serveur)
  let ending: Promise<void> | null = null;
  db._after["enrichmentJob.findFirst"] = async () => {
    if (ending) return;
    ending = finalizeJob(job().id as string);
    await sleep(20);
  };
  try {
    const r = await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p3", "p4"], start: false });
    await ending;
    assert.equal(r.added, 2);
  } finally {
    delete db._after["enrichmentJob.findFirst"];
  }
  // Jamais un travail terminé avec des prospects en attente
  for (const j of db._tables.enrichmentJob) {
    const left = items().filter((i) => i.jobId === j.id && i.status === "PENDING").length;
    assert.ok(!(left && j.status !== "RUNNING"), `travail ${j.status} avec ${left} prospect(s) en attente`);
  }
  await runWorker();
  assert.deepEqual(done.sort(), ["p3", "p4"]);
  assert.equal(byStatus("PENDING"), 0);
});

test("double-clic sur « Enrichir » : un seul travail, chaque prospect une seule fois, un seul « lancé » au journal", async () => {
  reset(3);
  let calls = 0;
  setEnrichmentProcessor(async () => { calls++; return "ENRICHED"; });
  db._tables.activityLog = [];
  const ids = ["p1", "p2", "p3"];
  // Les deux requêtes lisent « aucun travail en cours » avant que l'une ou l'autre en crée un
  const a = enqueueEnrichment({ workspaceId: "ws", prospectIds: ids, start: false });
  const b = enqueueEnrichment({ workspaceId: "ws", prospectIds: ids, start: false });
  const [ra, rb] = [await a, await b];
  assert.equal(db._tables.enrichmentJob.length, 1, "un seul travail");
  assert.equal(items().length, 3);
  assert.equal(ra.added + rb.added, 3, "la 2e requête n'ajoute rien");
  await runWorker();
  assert.equal(calls, 3);
  const started = (db._tables.activityLog ?? []).filter((l) => l.action === "enrichment_started").length;
  assert.equal(started, 1);
});

test("refaire un prospect déjà en cours de traitement : jamais remis à zéro (pas enrichi deux fois en même temps)", async () => {
  reset(1);
  setEnrichmentProcessor(async () => "ENRICHED");
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  const it = items()[0];
  it.status = "RUNNING"; it.attempts = 1; it.lockedUntil = new Date(Date.now() + LEASE_MS);
  const r = await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  assert.equal(r.added, 0);
  assert.equal(it.status, "RUNNING");
  assert.equal(it.attempts, 1);
  // Terminé : on peut le refaire
  it.status = "ENRICHED";
  const r2 = await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  assert.equal(r2.added, 1);
  assert.equal(it.status, "PENDING");
});

test("« Arrêter » au moment où le travail se termine : jamais « arrêté » après « terminé »", async () => {
  reset(1);
  setEnrichmentProcessor(async () => "ENRICHED");
  db._tables.activityLog = [];
  await enqueueEnrichment({ workspaceId: "ws", prospectIds: ["p1"], start: false });
  const { finalizeJob } = await import("../src/lib/enrichment-queue");
  items()[0].status = "ENRICHED";
  // « Arrêter » a lu le travail « en cours » ; il se termine juste après (autre boucle)
  let ending: Promise<void> | null = null;
  db._after["enrichmentJob.findFirst"] = async () => {
    if (ending) return;
    ending = finalizeJob(job().id as string);
    await sleep(20);
  };
  let stopped: boolean;
  try {
    stopped = await cancelEnrichment("ws");
    await ending;
  } finally {
    delete db._after["enrichmentJob.findFirst"];
  }
  assert.equal(job().status, stopped ? "CANCELLED" : "DONE");
  const logs = (db._tables.activityLog ?? []).filter((l) => l.action === "enrichment_completed");
  assert.equal(logs.length, 1, "un seul message de fin");
});

run("File d'enrichissement persistante");
