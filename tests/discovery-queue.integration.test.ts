/**
 * File de découverte persistante (Prisma simulé, Google Maps simulé).
 * Vérifie : prospects enregistrés avec la ville ciblée et l'identifiant Google ; rattachement à la campagne des
 * nouveaux ET des déjà connus encore libres ; reprise après redémarrage sans repayer ; arrêt ; quota = arrêt de tout ;
 * cible atteinte ; mémoire écrite APRÈS l'enregistrement ; rejets gardés et repêchables ; banc d'essai avant/après.
 * Run with: npx tsx tests/discovery-queue.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { installFakeMaps, roofingWorld } from "./helpers/fake-maps";
import {
  enqueueDiscovery, enqueueBenchmark, runDiscoveryWorker, cancelDiscovery, getDiscoveryProgress,
  DiscoveryConflictError, TASK_LEASE_MS,
} from "../src/lib/discovery-queue";
import { searchCity, createProspectFromResult, ECONOMIC_PLAN, type CitySearch, type SearchResult } from "../src/lib/discovery";

process.env.OUTSCRAPER_API_KEY = "test";
delete process.env.ANTHROPIC_API_KEY;
const db = installFakePrisma();
const world = roofingWorld();

function reset(opts: { cities?: string[]; companyAge?: string } = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.appSettings = [{
    id: "s1", workspaceId: "ws",
    data: { targeting: { keywords: ["toiture", "couvreur", "bardeaux"], blockedKeywords: ["matériaux de construction"], cities: opts.cities ?? ["Drummondville"], companyAge: opts.companyAge } },
  }];
  db._tables.campaign = [
    { id: "c1", workspaceId: "ws", number: 4, name: "toiture" },
    { id: "c2", workspaceId: "ws", number: 5, name: "autre" },
  ];
}
const tasks = () => db._tables.discoveryTask ?? [];
const job = () => (db._tables.discoveryJob ?? []).at(-1)!;
const prospects = () => db._tables.prospect ?? [];
const inCampaign = (c: string) => (db._tables.campaignContact ?? []).filter((x) => x.campaignId === c).map((x) => x.prospectId);

test("découverte complète : prospects avec ville ciblée et identifiant Google, rattachés à la campagne", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    const r = await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, campaignId: "c1", start: false });
    assert.deepEqual(r.addedTerms, ["Entrepreneur en toiture", "Roofing contractor"]);
    await runDiscoveryWorker();
    assert.equal(job().status, "DONE");
    const created = prospects();
    assert.ok(created.length >= 40, `${created.length} prospects`);
    assert.ok(created.every((p) => typeof p.googlePlaceId === "string" && p.googlePlaceId), "identifiant Google enregistré");
    const nicephore = created.filter((p) => p.city === "Saint-Nicéphore");
    assert.equal(nicephore.length, 4);
    assert.ok(nicephore.every((p) => p.searchCity === "Drummondville"));
    assert.equal(inCampaign("c1").length, created.length, "tous rattachés à la campagne");
    const p = await getDiscoveryProgress("ws");
    assert.equal(p.status, "done");
    assert.equal(p.completedCities, 1);
    assert.equal((p.result as { new: number }).new, created.length);
    assert.equal((p.result as { addedToCampaign: number }).addedToCampaign, created.length);
    // Journal + rejets motivés
    const log = (db._tables.activityLog ?? []).find((l) => l.action === "discovery_completed");
    assert.equal(log?.workspaceId, "ws");
    assert.ok((db._tables.discoveryRejection ?? []).some((x) => x.companyName === "Rénovations Gagné" && x.stage === "categorie_generique"));
    // Mémoire écrite après l'enregistrement, avec les prospects apportés
    const mem = db._tables.discoveryQuery ?? [];
    assert.ok(mem.length > 0 && mem.every((m) => (m.received as number) > 0), "seulement les recherches qui ont répondu");
    assert.ok(mem.some((m) => (m.prospectIds as string[]).length > 0));
  } finally {
    maps.restore();
  }
});

test("prospects déjà connus : rattachés seulement s'ils sont libres (jamais contactés, dans aucune autre campagne)", async () => {
  reset();
  db._tables.prospect = [
    { id: "k1", workspaceId: "ws", companyName: "Toitures Gagnon", city: "Drummondville", status: "NEW", archivedAt: null },
    { id: "k2", workspaceId: "ws", companyName: "Couvreur Gauthier inc.", city: "Drummondville", status: "CONTACTED", archivedAt: null },
    { id: "k3", workspaceId: "ws", companyName: "Toitures Morin", city: "Drummondville", status: "NEW", archivedAt: null },
    { id: "k4", workspaceId: "ws", companyName: "Toitures Bouchard", city: "Drummondville", status: "NEW", archivedAt: new Date() },
  ];
  db._tables.campaignContact = [{ id: "cc0", campaignId: "c2", prospectId: "k3" }];
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, campaignId: "c1", start: false });
    await runDiscoveryWorker();
    const c1 = inCampaign("c1");
    const known = (db._tables.discoveryJobProspect ?? []).filter((l) => l.kind === "KNOWN").map((l) => l.prospectId);
    assert.deepEqual([...known].sort(), ["k1", "k2", "k3"], "les trois connus actifs sont retrouvés");
    assert.ok(c1.includes("k1"), "connu et libre : rattaché");
    assert.ok(!c1.includes("k2"), "déjà contacté : pas rattaché");
    assert.ok(!c1.includes("k3"), "dans une autre campagne : pas rattaché");
    assert.ok(!c1.includes("k4"), "archivé : ignoré");
    assert.equal(prospects().filter((p) => p.companyName === "Toitures Bouchard").length, 1, "un archivé n'est pas recréé");
    const res = job().result as { attachedKnown: number; known: number };
    assert.equal(res.attachedKnown, 1);
  } finally {
    maps.restore();
  }
});

test("reprise après un redémarrage : la ville reprend avec les résultats déjà payés (aucune nouvelle recherche)", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const t = tasks()[0];
    // Le serveur s'est arrêté juste après les recherches : résultats gardés dans la tâche, bail expiré
    const settings = job().settings as { targeting: never; terms: string[]; targetCities: string[] };
    const raw: CitySearch = await searchCity({
      workspaceId: "ws", city: "Drummondville", settings: settings.targeting, terms: settings.terms, targetCities: settings.targetCities,
      plan: ECONOMIC_PLAN, isCancelled: () => false,
    });
    Object.assign(t, { status: "RUNNING", attempts: 1, raw, lockedUntil: new Date(Date.now() - 1000) });
    const paid = maps.calls.length;
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, paid, "aucune recherche Google Maps repayée");
    assert.equal(t.status, "DONE");
    assert.ok(prospects().length >= 40);
    assert.equal(job().status, "DONE");
  } finally {
    maps.restore();
  }
});

test("bail encore valide : la ville n'est pas prise une 2e fois", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    Object.assign(tasks()[0], { status: "RUNNING", attempts: 1, lockedUntil: new Date(Date.now() + TASK_LEASE_MS) });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, 0);
    assert.equal(job().status, "RUNNING");
  } finally {
    maps.restore();
  }
});

test("une seule découverte à la fois (409)", async () => {
  reset();
  await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 10, start: false });
  await assert.rejects(enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 10, start: false }), DiscoveryConflictError);
});

test("arrêt : les villes restantes sont annulées, rien n'est cherché ni mémorisé", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, start: false });
    assert.equal(await cancelDiscovery("ws"), true);
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, 0);
    assert.equal(job().status, "CANCELLED");
    assert.ok(tasks().every((t) => t.status === "CANCELLED"));
    assert.equal((db._tables.discoveryQuery ?? []).length, 0);
    assert.equal((await getDiscoveryProgress("ws")).status, "cancelled");
  } finally {
    maps.restore();
  }
});

test("crédits épuisés (402) : TOUTE la découverte s'arrête avec un message clair, une seule recherche brûlée", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world, { respond: () => new Response("Payment required", { status: 402 }) });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, start: false });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, 1, "la 2e ville n'est pas tentée");
    assert.equal(job().status, "FAILED");
    assert.equal(tasks()[1].status, "CANCELLED");
    const p = await getDiscoveryProgress("ws");
    assert.equal(p.status, "error");
    assert.match(String(p.error), /Crédits Outscraper épuisés/);
    assert.equal((db._tables.discoveryQuery ?? []).length, 0, "rien de mémorisé");
  } finally {
    maps.restore();
  }
});

test("réponse 200 sans données : comptée en erreur, recherche non mémorisée (retentée la prochaine fois)", async () => {
  reset();
  const maps = installFakeMaps(world, { respond: (q) => (q.startsWith("bardeaux") ? Response.json({ status: "Pending" }) : null) });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    const stats = tasks()[0].stats as { queries: { query: string; error?: string }[] };
    const bad = stats.queries.find((q) => q.query.startsWith("bardeaux"));
    assert.ok(bad, "la recherche a été tentée");
    assert.match(String(bad.error), /sans données/);
    assert.equal(maps.calls.filter((c) => c.query.startsWith("bardeaux")).length, 2, "un nouvel essai, pas plus");
    assert.ok(!(db._tables.discoveryQuery ?? []).some((m) => String(m.query).startsWith("bardeaux")));
    assert.ok((db._tables.discoveryQuery ?? []).some((m) => String(m.query).startsWith("toiture")), "les autres recherches sont mémorisées");
  } finally {
    maps.restore();
  }
});

test("cible atteinte : la ville en cours est gardée en entier, les villes suivantes ne sont pas cherchées", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 5, start: false });
    await runDiscoveryWorker();
    assert.ok(prospects().length > 5, "pas de troncature au milieu d'une ville (résultats déjà payés)");
    assert.equal(tasks()[1].status, "SKIPPED");
    assert.ok(!maps.calls.some((c) => c.query.includes("Victoriaville")));
    assert.equal(job().status, "DONE");
  } finally {
    maps.restore();
  }
});

test("2e découverte du même métier : recherches récentes sautées, leurs prospects réutilisés et rattachés", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    const first = prospects().length;
    const callsFirst = maps.calls.length;
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, campaignId: "c1", start: false });
    await runDiscoveryWorker();
    const second = maps.calls.length - callsFirst;
    assert.ok(second < callsFirst / 2, `presque rien de repayé (${second} recherches contre ${callsFirst})`);
    assert.equal(prospects().length, first, "aucun doublon créé");
    assert.ok(inCampaign("c1").length >= first - 2, `prospects réutilisés rattachés (${inCampaign("c1").length}/${first})`);
  } finally {
    maps.restore();
  }
});

test("repêchage : un rejet devient un prospect", async () => {
  reset();
  const data: SearchResult = { companyName: "Rénovations Gagné", city: "Drummondville", searchCity: "Drummondville", industry: "Entrepreneur général", source: "outscraper", placeId: "place_x", phone: "819-555-0000" };
  const saved = await createProspectFromResult(data, { workspaceId: "ws", batchId: "b1" });
  assert.equal(saved?.created, true);
  const p = prospects().find((x) => x.id === saved?.id);
  assert.equal(p?.searchCity, "Drummondville");
  assert.equal(p?.googlePlaceId, "place_x");
});

test("banc d'essai : avant et après sur les mêmes réponses de Google, rien d'enregistré dans la liste", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueBenchmark({
      workspaceId: "ws",
      pairs: [{ label: "Toiture — Drummondville", city: "Drummondville", keywords: ["toiture", "couvreur", "bardeaux"], groundTruth: "toiture-drummondville" }],
      start: false,
    });
    await runDiscoveryWorker();
    assert.equal(job().status, "DONE");
    assert.equal(prospects().length, 0, "mesure seulement");
    assert.equal((db._tables.discoveryQuery ?? []).length, 0, "la mémoire des recherches n'est pas touchée");
    const res = job().result as { pairs: { avant: { kept: number; results: number }; apres: { kept: number; groundTruth?: unknown } }[]; totalCost: number };
    const [pair] = res.pairs;
    assert.ok(pair.apres.kept > pair.avant.kept, `${pair.avant.kept} → ${pair.apres.kept}`);
    assert.equal(pair.avant.results, 0, "« avant » réutilise les pages déjà reçues : 0 $");
    assert.ok(pair.apres.groundTruth, "comparaison à la liste de référence");
    const p = await getDiscoveryProgress("ws", "benchmark");
    assert.equal(p.status, "done");
  } finally {
    maps.restore();
  }
});

run("Découverte — file persistante");
