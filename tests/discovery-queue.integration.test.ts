/**
 * File de découverte persistante (Prisma simulé, Google Maps simulé).
 * Vérifie : prospects enregistrés avec la ville ciblée et l'identifiant Google ; rattachement à la campagne des
 * nouveaux ET des déjà connus encore libres ; reprise après redémarrage sans repayer ; arrêt ; quota = arrêt de tout ;
 * cible atteinte ; mémoire écrite APRÈS l'enregistrement ; rejets gardés et repêchables ; banc d'essai avant/après.
 * Run with: npx tsx tests/discovery-queue.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma, uniqueError } from "./helpers/fake-prisma";
import { installFakeMaps, roofingWorld } from "./helpers/fake-maps";
import {
  enqueueDiscovery, enqueueBenchmark, runDiscoveryWorker, cancelDiscovery, getDiscoveryProgress,
  DiscoveryConflictError, TASK_LEASE_MS, finalizeJob,
} from "../src/lib/discovery-queue";
import {
  searchCity, processCity, createProspectFromResult, findExistingProspect, likeLiteral, ECONOMIC_PLAN,
  type CitySearch, type CityContext, type SearchResult,
} from "../src/lib/discovery";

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

test("réponse 200 sans données : erreur, AUCUN nouvel essai (elle a pu être facturée), recherche non mémorisée", async () => {
  reset();
  const maps = installFakeMaps(world, { respond: (q) => (q.startsWith("bardeaux") ? Response.json({ unexpected: true }) : null) });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    const stats = tasks()[0].stats as { queries: { query: string; error?: string }[] };
    const bad = stats.queries.find((q) => q.query.startsWith("bardeaux"));
    assert.ok(bad, "la recherche a été tentée");
    assert.match(String(bad.error), /sans données/);
    assert.equal(maps.calls.filter((c) => c.query.startsWith("bardeaux")).length, 1, "jamais repayée");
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

test("finalisation reprise après une panne de base : rattachement et journal une seule fois, chiffres gardés", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, campaignId: "c1", start: false });
    // Tout est fait (campagne, journal) ; la dernière écriture de la finalisation tombe sur une panne passagère
    let broke = false;
    db._after["discoveryJob.findUnique"] = (a) => {
      const sel = (a as { select?: Record<string, unknown> })?.select;
      if (!broke && job().status === "FINALIZING" && sel && Object.keys(sel).join() === "cancelRequested") {
        broke = true;
        db._failOnce["discoveryJob.updateMany"] = new Error("Can't reach database server");
      }
    };
    try {
      await runDiscoveryWorker();
    } finally {
      delete db._after["discoveryJob.findUnique"];
      delete db._failOnce["discoveryJob.updateMany"];
    }
    assert.ok(broke, "la panne a eu lieu");
    assert.equal(job().status, "FINALIZING", "reprise plus tard");
    const attached = inCampaign("c1").length;
    assert.ok(attached > 0);
    // Reprise (planificateur, autre serveur) une fois le bail passé
    await finalizeJob(job().id as string, new Date(Date.now() + 5 * 60_000));
    assert.equal(job().status, "DONE");
    const logs = (action: string) => (db._tables.activityLog ?? []).filter((l) => l.action === action).length;
    assert.equal(logs("campaign_contacts_added"), 1, "« ajoutés à la campagne » une seule fois");
    assert.equal(logs("discovery_completed"), 1, "« Découverte terminée » une seule fois");
    assert.equal((job().result as { addedToCampaign: number }).addedToCampaign, attached, "le chiffre réel est gardé (pas 0)");
    assert.equal(inCampaign("c1").length, attached);
  } finally {
    maps.restore();
  }
});

test("même entreprise Google enregistrée entre-temps sous un autre nom : retrouvée, jamais en double ni prise pour une archivée", async () => {
  reset();
  const data: SearchResult = { companyName: "Rénovations Gagné inc.", city: "Drummondville", searchCity: "Drummondville", industry: "Couvreur", source: "outscraper", placeId: "place_g" };
  // Un repêchage (ou une autre ville) l'a déjà créée avec le nom brut de Google
  const first = await createProspectFromResult(data, { workspaceId: "ws" });
  // La ville en cours l'enregistre sous le nom nettoyé par l'IA
  const second = await createProspectFromResult(data, { workspaceId: "ws", name: "Rénovations Gagné" });
  assert.deepEqual(second, { id: first!.id, created: false });
  assert.equal(prospects().filter((x) => x.googlePlaceId === "place_g").length, 1);
  // Archivée : jamais remise dans la liste
  prospects().find((x) => x.id === first!.id)!.archivedAt = new Date();
  assert.equal(await createProspectFromResult(data, { workspaceId: "ws", name: "Gagné Rénovations" }), null);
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

/** Contexte de recherche d'une ville comme le travailleur le construit (sans mémoire ni cible). */
function cityCtx(extra: Partial<CityContext> = {}): CityContext {
  const settings = job().settings as { targeting: CityContext["settings"]; terms: string[]; targetCities: string[] };
  return {
    workspaceId: "ws", city: "Drummondville", settings: settings.targeting, terms: settings.terms, targetCities: settings.targetCities,
    plan: ECONOMIC_PLAN, isCancelled: () => false, ...extra,
  };
}

test("recherche « en attente » (202) : relue gratuitement jusqu'au résultat, jamais repayée", async () => {
  reset();
  process.env.OUTSCRAPER_POLL_MS = "1";
  let sent = false;
  const maps = installFakeMaps(world, {
    respond: (q, skip) => {
      if (sent || skip > 0 || !q.startsWith("bardeaux")) return null;
      sent = true;
      return Response.json({ id: "req-1", status: "Pending", results_location: "https://api.outscraper.cloud/requests/req-1" }, { status: 202 });
    },
    poll: (id) => maps.polls.length < 3
      ? Response.json({ id, status: "Pending" })
      : Response.json({ id, status: "Success", data: [[{ name: "Toitures Attente", city: "Drummondville", phone: "819-499-0001", type: "Entrepreneur en toiture", place_id: "place_attente", reviews: 40 }]] }),
  });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.equal(maps.calls.filter((c) => c.query.startsWith("bardeaux") && c.skip === 0).length, 1, "une seule recherche payée");
    assert.equal(maps.polls.length, 3, "relue jusqu'au résultat");
    assert.ok(prospects().some((p) => p.companyName === "Toitures Attente"), "le résultat relu est enregistré");
    const stats = tasks()[0].stats as { queries: { query: string; error?: string }[] };
    assert.ok(!stats.queries.find((q) => q.query.startsWith("bardeaux"))?.error);
  } finally {
    delete process.env.OUTSCRAPER_POLL_MS;
    maps.restore();
  }
});

test("reprise en pleine ville : les pages déjà reçues ne sont pas repayées, le coût total reste juste", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    // Le serveur s'arrête après la 2e vague de recherches : seule la sauvegarde en cours de route existe
    const checkpoints: CitySearch[] = [];
    const full = await searchCity(cityCtx({ onCheckpoint: async (p) => { checkpoints.push(JSON.parse(JSON.stringify(p))); } }));
    const fullCalls = maps.calls.length;
    assert.ok(checkpoints.length >= 3, `${checkpoints.length} sauvegardes`);
    const partial = checkpoints[1];
    assert.equal(partial.complete, false);
    const pagesKept = Object.keys(partial.pages ?? {}).length;
    assert.ok(pagesKept > 0 && pagesKept < Object.keys(full.pages ?? {}).length);
    const t = tasks()[0];
    Object.assign(t, { status: "RUNNING", attempts: 1, raw: partial, lockedUntil: new Date(Date.now() - 1000) });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length - fullCalls, fullCalls - pagesKept, "seules les pages manquantes sont payées");
    assert.equal(t.status, "DONE");
    assert.equal((t.stats as { records: number }).records, full.records, "résultats facturés : avant + après la reprise");
    assert.equal((t.raw as CitySearch).complete, true);
  } finally {
    maps.restore();
  }
});

test("reprise d'une ville : les prospects déjà créés par CETTE découverte restent « nouveaux » et vont dans la campagne", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, campaignId: "c1", start: false });
    db._tables.prospect = [
      { id: "own1", workspaceId: "ws", companyName: "Toitures Gagnon", city: "Drummondville", status: "NEW", archivedAt: null, importBatchId: job().batchId },
    ];
    await runDiscoveryWorker();
    const link = (db._tables.discoveryJobProspect ?? []).find((l) => l.prospectId === "own1");
    assert.equal(link?.kind, "NEW");
    assert.equal(job().newCount, prospects().length, "tous comptés une fois comme nouveaux");
    assert.equal(job().knownCount, 0);
    assert.ok(inCampaign("c1").includes("own1"));
  } finally {
    maps.restore();
  }
});

test("cible : la ville cesse de chercher quand elle a assez d'entreprises (dépense limitée)", async () => {
  reset();
  let maps = installFakeMaps(world);
  let big: number;
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    big = maps.calls.length;
  } finally {
    maps.restore();
  }
  reset();
  maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 3, start: false });
    await runDiscoveryWorker();
    assert.equal(new Set(maps.calls.map((c) => c.query)).size, 1, "une seule recherche lancée");
    assert.ok(maps.calls.length < big, `${maps.calls.length} pages contre ${big}`);
    assert.ok(prospects().length >= 3, "la cible est atteinte");
    const stats = tasks()[0].stats as { avoided: number; queries: { pages: number }[] };
    assert.ok(stats.avoided > 0, "recherches évitées comptées");
    // Une recherche commencée va au bout de ses pages : la mémoire ne la croit pas finie à tort
    assert.equal(stats.queries[0].pages, maps.calls.length, "pages suivantes lues malgré la cible");
  } finally {
    maps.restore();
  }
});

test("recherche élargie décochée : ni municipalités voisines ni pages suivantes", async () => {
  reset();
  (db._tables.appSettings[0].data as { targeting: Record<string, unknown> }).targeting.wideSearch = false;
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.ok(maps.calls.every((c) => c.skip === 0), "aucune page suivante");
    assert.ok(!maps.calls.some((c) => /Saint-Lucien|Wickham|Saint-Cyrille/.test(c.query)), "aucune voisine");
    assert.ok(!prospects().some((p) => p.city === "Wickham"));
  } finally {
    maps.restore();
  }
});

test("nouveau prospect archivé ou supprimé pendant la découverte : pas remis dans la campagne", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, campaignId: "c1", start: false });
    db._tables.prospect = [{ id: "arch", workspaceId: "ws", companyName: "Ancienne Toiture", city: "Drummondville", status: "NEW", archivedAt: new Date() }];
    db._tables.discoveryJobProspect = [
      { id: "l1", jobId: job().id, workspaceId: "ws", prospectId: "arch", kind: "NEW", taskId: "autre" },
      { id: "l2", jobId: job().id, workspaceId: "ws", prospectId: "supprime", kind: "NEW", taskId: "autre" },
    ];
    await runDiscoveryWorker();
    assert.equal(job().status, "DONE");
    assert.ok(!inCampaign("c1").includes("arch"));
    assert.ok(!inCampaign("c1").includes("supprime"));
    assert.ok(inCampaign("c1").length > 0, "les autres nouveaux sont rattachés");
  } finally {
    maps.restore();
  }
});

test("« Arrêter » pendant la finalisation : pris en compte, même après un redémarrage", async () => {
  reset();
  await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
  const j = job();
  for (const t of tasks()) Object.assign(t, { status: "DONE", stats: { found: 0 } });
  Object.assign(j, { status: "FINALIZING", lockedUntil: new Date(Date.now() - 1000) });
  assert.equal(await cancelDiscovery("ws"), true);
  assert.equal(j.cancelRequested, true, "demande gardée en base");
  await runDiscoveryWorker();
  assert.equal(j.status, "CANCELLED");
  assert.equal((await getDiscoveryProgress("ws")).status, "cancelled");
});

test("base indisponible pour la mémoire : aucune recherche payée à l'aveugle, travail en échec avec le motif", async () => {
  reset();
  const maps = installFakeMaps(world);
  db._failures["discoveryQuery.findMany"] = new Error("base indisponible");
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, 0, "sans mémoire, on ne repaie pas toutes les recherches");
    assert.equal(tasks()[0].status, "FAILED");
    assert.equal(job().status, "FAILED");
    const p = await getDiscoveryProgress("ws");
    assert.equal(p.status, "error");
    assert.match(String(p.error), /Aucune ville n'a pu être cherchée : base indisponible/);
  } finally {
    delete db._failures["discoveryQuery.findMany"];
    maps.restore();
  }
});

test("deux lancements simultanés : l'index unique refuse le 2e (409, pas une erreur 500)", async () => {
  reset();
  db._failures["discoveryJob.create"] = uniqueError(["workspaceId"]);
  try {
    await assert.rejects(enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 10, start: false }), DiscoveryConflictError);
  } finally {
    delete db._failures["discoveryJob.create"];
  }
  // Et l'index lui-même (simulé) : un 2e travail actif est refusé même sans la vérification préalable
  await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 10, start: false });
  await assert.rejects(
    (db as unknown as { discoveryJob: { create: (a: unknown) => Promise<unknown> } }).discoveryJob.create({ data: { workspaceId: "ws", batchId: "b", settings: {} } }),
    (e: { code?: string }) => e.code === "P2002"
  );
});

test("aucun mot-clé ni requête dans Ciblage : refus clair avant toute recherche", async () => {
  reset();
  (db._tables.appSettings[0].data as { targeting: Record<string, unknown> }).targeting.keywords = [];
  await assert.rejects(enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 10, start: false }), /Aucun mot-clé/);
  assert.equal((db._tables.discoveryJob ?? []).length, 0);
});

test("« Arrêter » pendant le filtrage : la ville payée est enregistrée quand même, les catégories non vérifiées vont aux rejets", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const search = await searchCity(cityCtx());
    const out = await processCity(cityCtx({ isCancelled: () => true }), search, { batchId: "b-stop" });
    assert.equal(out.cancelled, true);
    assert.ok(out.created.length >= 30, `${out.created.length} enregistrés malgré l'arrêt`);
    const unverified = out.rejections.filter((r) => /Non vérifié/.test(r.reason));
    assert.ok(unverified.some((r) => r.companyName === "Rénovations Gagné"), "catégorie générique non prouvée : repêchable");
    const unverifiedQueries = new Set(unverified.flatMap((r) => r.data._queries ?? []));
    assert.ok(!out.perQuery.some((q) => unverifiedQueries.has(q.query)), "ses recherches ne sont pas mémorisées");
  } finally {
    maps.restore();
  }
});

test("même nom dans la même ville (contrainte unique) : le prospect existant est réutilisé, pas d'erreur", async () => {
  reset();
  const base: SearchResult = { companyName: "Toitures Doublon", city: "Drummondville", industry: "Toiture", source: "outscraper", placeId: "pa" };
  const first = await createProspectFromResult(base, { workspaceId: "ws" });
  const again = await createProspectFromResult({ ...base, placeId: "pb", phone: "819-000-1111" }, { workspaceId: "ws" });
  assert.equal(first?.created, true);
  assert.deepEqual(again, { id: first?.id, created: false });
  assert.equal(prospects().length, 1);
  // Repêchage : même entreprise = identifiant Google ou nom + ville (sans tenir compte de la casse) ; un téléphone partagé ne suffit pas
  db._tables.prospect[0].phone = "819-000-2222";
  const byName = await findExistingProspect("ws", { companyName: "toitures doublon", city: "drummondville", industry: "", source: "outscraper" });
  assert.equal(byName?.id, first?.id);
  const byPlace = await findExistingProspect("ws", { companyName: "Nom changé", city: "Wickham", industry: "", source: "outscraper", placeId: "pa" });
  assert.equal(byPlace?.id, first?.id);
  const samePhone = await findExistingProspect("ws", { companyName: "Gouttières Doublon", city: "Drummondville", industry: "", source: "outscraper", phone: "819-000-2222" });
  assert.equal(samePhone, null, "autre entreprise du même propriétaire : pas confondue");
  // Un prospect actif passe avant un archivé
  db._tables.prospect.push({ id: "old", workspaceId: "ws", companyName: "Nom changé", city: "Wickham", googlePlaceId: "pz", archivedAt: new Date() });
  db._tables.prospect.push({ id: "live", workspaceId: "ws", companyName: "Nom Changé", city: "Wickham", archivedAt: null });
  const preferActive = await findExistingProspect("ws", { companyName: "Nom changé", city: "Wickham", industry: "", source: "outscraper", placeId: "pz" });
  assert.equal(preferActive?.id, "live");
});

test("crédits épuisés en pleine ville : les recherches finies sont mémorisées (jamais repayées), la coupée ne l'est pas", async () => {
  reset();
  let maps = installFakeMaps(world, { respond: (q) => (q.startsWith("bardeaux") ? new Response("Payment required", { status: 402 }) : null) });
  let remembered: string[];
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.equal(job().status, "FAILED");
    assert.ok(prospects().length > 0, "ce qui a été payé est enregistré");
    remembered = (db._tables.discoveryQuery ?? []).map((m) => String(m.query));
    assert.ok(remembered.length > 0, "recherches finies mémorisées");
    assert.ok(!remembered.some((q) => q.startsWith("bardeaux")), "la recherche refusée n'est pas mémorisée");
    const truncated = (tasks()[0].stats as { queries: { query: string; truncated?: boolean }[] }).queries.filter((q) => q.truncated).map((q) => q.query);
    assert.ok(!remembered.some((q) => truncated.includes(q)), "les recherches coupées par l'arrêt ne sont pas mémorisées");
  } finally {
    maps.restore();
  }
  // Crédits rechargés : la découverte suivante ne repaie pas les recherches déjà faites
  maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.ok(!maps.calls.some((c) => remembered.some((q) => c.query.startsWith(q))), "aucune recherche mémorisée repayée");
  } finally {
    maps.restore();
  }
});

test("« Arrêter » pendant qu'une ville payée attend sa reprise : ses résultats sont enregistrés, rien n'est repayé", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, campaignId: "c1", start: false });
    const checkpoints: CitySearch[] = [];
    await searchCity(cityCtx({ onCheckpoint: async (p) => { checkpoints.push(JSON.parse(JSON.stringify(p))); } }));
    const paid = maps.calls.length;
    const [t0, t1] = tasks();
    // Redémarrage en pleine ville : bail encore valide, l'utilisateur clique « Arrêter »
    // Sauvegarde en pleine ville avec au moins une recherche finie (sauvegardes après chaque page payée)
    const partial = checkpoints.find((c) => c.queries.length >= 3)!;
    assert.ok(Object.keys(partial.pages ?? {}).length < Object.keys(checkpoints.at(-1)!.pages ?? {}).length);
    Object.assign(t0, { status: "RUNNING", attempts: 1, raw: partial, lockedUntil: new Date(Date.now() + TASK_LEASE_MS) });
    assert.equal(await cancelDiscovery("ws"), true);
    assert.equal(job().status, "CANCELLING");
    assert.equal(t1.status, "CANCELLED", "la ville qui n'a rien payé est annulée");
    // Bail expiré : la ville payée est enregistrée en mode arrêt
    await runDiscoveryWorker({ now: () => new Date(Date.now() + TASK_LEASE_MS + 1000) });
    assert.equal(maps.calls.length, paid, "aucune nouvelle recherche");
    assert.equal(t0.status, "CANCELLED");
    assert.ok(prospects().length > 0, "résultats payés enregistrés");
    assert.ok(inCampaign("c1").length > 0, "et rattachés à la campagne");
    assert.ok((db._tables.discoveryQuery ?? []).length > 0, "les recherches finies sont mémorisées");
    assert.equal(job().status, "CANCELLED");
  } finally {
    maps.restore();
  }
});

test("erreur de base APRÈS l'enregistrement d'une ville : jamais rouverte (rejets écrits une seule fois)", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    db._failOnce["discoveryTask.findMany"] = new Error("Connection terminated unexpectedly");
    await runDiscoveryWorker();
    assert.equal(db._failOnce["discoveryTask.findMany"], undefined, "la panne a bien eu lieu");
    assert.equal(tasks()[0].status, "DONE");
    assert.equal(job().status, "DONE");
    const rej = db._tables.discoveryRejection ?? [];
    assert.ok(rej.length > 0);
    assert.equal(new Set(rej.map((r) => `${r.companyName}|${r.stage}`)).size, rej.length, "aucun rejet en double");
    assert.equal(job().newCount, prospects().length, "compteurs rattrapés à la finalisation");
  } finally {
    maps.restore();
  }
});

test("reprise d'une ville : une entreprise retrouvée deux fois (même téléphone) n'est comptée qu'une fois", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const search = await searchCity(cityCtx());
    const first = search.results.find((r) => r.phone && (r.reviewCount ?? 0) >= 25)!;
    search.results.push({ ...first, companyName: `${first.companyName} (2e fiche)`, placeId: "place_double" });
    const a = await processCity(cityCtx(), search, { batchId: "b-retry" });
    const b = await processCity(cityCtx(), search, { batchId: "b-retry" });
    assert.ok(a.created.length > 0);
    assert.equal(b.created.length, a.created.length, "2e passage : mêmes nouveaux, sans doublon");
    assert.equal(new Set(b.created).size, b.created.length);
  } finally {
    maps.restore();
  }
});

test("crédits refusés pendant une vague : les recherches voisines finies (plus lentes) sont quand même mémorisées", async () => {
  reset();
  const maps = installFakeMaps(world, { respond: (q) => (q.startsWith("bardeaux") ? new Response("Payment required", { status: 402 }) : null) });
  // Google répond plus lentement que le refus : les voisines de la vague finissent APRÈS l'arrêt
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.outscraper.cloud/") && !decodeURIComponent(url).includes("bardeaux")) await new Promise((r) => setTimeout(r, 30));
    return inner(input, init);
  }) as typeof fetch;
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    const stats = tasks()[0].stats as { queries: { query: string; truncated?: boolean; pages: number; received: number }[] };
    const remembered = (db._tables.discoveryQuery ?? []).map((m) => String(m.query));
    assert.ok(remembered.length >= 2, `recherches de la vague du refus mémorisées (${remembered.join(" ; ")})`);
    for (const q of stats.queries.filter((x) => x.truncated)) {
      assert.ok(!remembered.includes(q.query), `${q.query} coupée : pas mémorisée`);
    }
    const short = stats.queries.find((q) => !q.query.startsWith("bardeaux") && q.received > 0 && q.received < 20);
    if (short) assert.ok(!short.truncated && remembered.includes(short.query), "une recherche courte (finie) n'est pas « coupée »");
  } finally {
    globalThis.fetch = inner;
    maps.restore();
  }
});

test("cible atteinte pendant qu'une ville payée attend son nouvel essai : ville enregistrée, découverte « terminée » (pas « arrêtée »)", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 3, start: false });
    const checkpoints: CitySearch[] = [];
    await searchCity(cityCtx({ onCheckpoint: async (p) => { checkpoints.push(JSON.parse(JSON.stringify(p))); } }));
    const paid = maps.calls.length;
    const [t0, t1] = tasks();
    Object.assign(t0, { status: "PENDING", attempts: 1, raw: checkpoints[1], availableAt: new Date(Date.now() + 30_000) });
    Object.assign(t1, { status: "DONE", stats: { found: 5, created: 5 }, finishedAt: new Date() });
    Object.assign(job(), { newCount: 5 });
    await runDiscoveryWorker({ now: () => new Date(Date.now() + 31_000) });
    assert.equal(maps.calls.length, paid, "aucune nouvelle recherche (cible atteinte)");
    assert.equal(t0.status, "DONE");
    assert.ok(prospects().length > 0, "résultats payés enregistrés");
    assert.equal(job().status, "DONE");
    assert.equal((job().result as { cancelled: boolean }).cancelled, false);
  } finally {
    maps.restore();
  }
});

test("finalisation interrompue alors qu'une ville payée attend : la file reprend la ville au lieu de rester bloquée", async () => {
  reset();
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const raw = await searchCity(cityCtx());
    const paid = maps.calls.length;
    Object.assign(tasks()[0], { status: "PENDING", attempts: 1, raw, availableAt: new Date(0) });
    Object.assign(job(), { status: "FINALIZING", lockedUntil: new Date(Date.now() - 1000) });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, paid);
    assert.equal(tasks()[0].status, "DONE");
    assert.ok(prospects().length > 0);
    assert.equal(job().status, "DONE");
  } finally {
    maps.restore();
  }
});

test("repêchage : % et _ dans un nom sont du texte, pas des jokers", async () => {
  reset();
  db._tables.prospect = [
    { id: "p100", workspaceId: "ws", companyName: "Toitures 100 Pro", city: "Drummondville", archivedAt: null },
    { id: "pxb", workspaceId: "ws", companyName: "AxB Toiture", city: "Drummondville", archivedAt: null },
  ];
  const pct = await findExistingProspect("ws", { companyName: "Toitures 100% Pro", city: "Drummondville", industry: "", source: "outscraper", placeId: "neuf1" });
  assert.equal(pct, null);
  const und = await findExistingProspect("ws", { companyName: "A_B Toiture", city: "Drummondville", industry: "", source: "outscraper", placeId: "neuf2" });
  assert.equal(und, null);
  const same = await findExistingProspect("ws", { companyName: "axb toiture", city: "DRUMMONDVILLE", industry: "", source: "outscraper" });
  assert.equal(same?.id, "pxb");
});

test("reprise : la recherche rejouée garde TOUTES les pages déjà payées et ne paie rien de plus pour une recherche finie", async () => {
  reset();
  // 30 couvreurs qui sortent sur « toiture » ET « couvreur » ; « toiture » répond plus lentement (ordre d'arrivée réel)
  const overlap = Array.from({ length: 30 }, (_, i) => ({
    name: `Toitures Nom${i}`, zone: "Drummondville", city: "Drummondville", category: "Entrepreneur en toiture",
    terms: ["toiture", "couvreur"], phone: `819-555-${String(1000 + i)}`, reviews: 30, roofer: true,
  }));
  const maps = installFakeMaps(overlap);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("api.outscraper") && /query=toiture/i.test(String(input))) await new Promise((r) => setTimeout(r, 40));
    return inner(input, init);
  }) as typeof fetch;
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    Object.assign(job().settings as Record<string, unknown>, { terms: ["bardeaux", "toiture", "couvreur"], plan: ECONOMIC_PLAN });
    const checkpoints: CitySearch[] = [];
    await searchCity(cityCtx({ onCheckpoint: async (p) => { checkpoints.push(JSON.parse(JSON.stringify(p))); } }));
    const cp = checkpoints[1]; // après la vague 2, le serveur redémarre
    globalThis.fetch = inner; // après le redémarrage, les pages viennent de la sauvegarde
    const t0 = tasks()[0];
    Object.assign(t0, { attempts: 1, raw: cp, status: "PENDING", availableAt: new Date(0) });
    const before = maps.calls.length;
    await runDiscoveryWorker();
    const raw = t0.raw as CitySearch;
    const lost = Object.keys(cp.pages ?? {}).filter((k) => !(k in (raw.pages ?? {})));
    assert.deepEqual(lost, [], "aucune page payée perdue");
    const finished = new Set(cp.queries.filter((q) => !q.truncated && !q.error).map((q) => q.query));
    const repaid = maps.calls.slice(before).filter((c) => [...finished].some((q) => c.query.startsWith(q)));
    assert.deepEqual(repaid, [], "rien de plus payé pour une recherche finie avant la coupure");
    assert.equal(t0.status, "DONE");
    assert.equal(prospects().length, 30, "toutes les entreprises payées enregistrées");
  } finally {
    globalThis.fetch = inner;
    maps.restore();
  }
});

test("« Arrêter » pendant la pause avant un nouvel essai (503) : la recherche n'est pas renvoyée", async () => {
  reset();
  let stopped = false;
  const maps = installFakeMaps(world, {
    respond: (q) => {
      if (!q.startsWith("Entrepreneur en toiture")) return null;
      setTimeout(() => { stopped = true; }, 300);
      return new Response("Service unavailable", { status: 503 });
    },
  });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const out = await searchCity(cityCtx({ isCancelled: () => stopped }));
    assert.equal(maps.calls.length, 1, "aucun envoi après « Arrêter »");
    assert.equal(out.complete, false);
    assert.equal(out.records, 0);
  } finally {
    maps.restore();
  }
});

test("« Arrêter » pendant qu'une recherche payée attend sa réponse : la réponse est gardée, rien n'est envoyé ensuite", async () => {
  reset();
  process.env.OUTSCRAPER_POLL_MS = "100";
  let stopped = false;
  let stoppedAt = 0;
  let sentAtStop = -1;
  let sent = false;
  const maps = installFakeMaps(world, {
    respond: (q, skip) => {
      if (sent || skip > 0) return null;
      sent = true;
      return Response.json({ id: "req-9", status: "Pending", results_location: "https://api.outscraper.cloud/requests/req-9" }, { status: 202 });
    },
    poll: (id) => {
      if (!stopped) { stopped = true; stoppedAt = Date.now(); sentAtStop = maps.calls.length; }
      // La réponse arrive bien après « Arrêter » (plus d'une vérification de l'arrêt entre-temps)
      return Date.now() - stoppedAt < 1200
        ? Response.json({ id, status: "Pending" })
        : Response.json({ id, status: "Success", data: [[{ name: "Toitures Pendant", city: "Drummondville", phone: "819-499-0009", type: "Entrepreneur en toiture", place_id: "place_pendant", reviews: 40 }]] });
    },
  });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    const out = await searchCity(cityCtx({ isCancelled: () => stopped }));
    assert.equal(maps.calls.length, sentAtStop, "aucun envoi après « Arrêter »");
    assert.ok(out.results.some((r) => r.companyName === "Toitures Pendant"), "la réponse payée arrivée après l'arrêt est gardée");
    assert.ok(out.records >= 1);
    assert.equal(out.complete, false);
  } finally {
    delete process.env.OUTSCRAPER_POLL_MS;
    maps.restore();
  }
});

test("« Arrêter » cliqué sur un AUTRE serveur (seulement en base) : aucune recherche payée envoyée ensuite, la ville est enregistrée", async () => {
  reset();
  process.env.OUTSCRAPER_POLL_MS = "100";
  let sentAtStop = -1;
  let first: string | null = null;
  let sent = false;
  const maps = installFakeMaps(world, {
    respond: (q, skip) => {
      if (skip > 0) return null;
      if (first === null) { first = q; return null; } // 1re vague : la recherche la plus forte, seule
      if (sent || q === first) return null;
      sent = true;
      return Response.json({ id: "req-10", status: "Pending", results_location: "https://api.outscraper.cloud/requests/req-10" }, { status: 202 });
    },
    poll: (id) => {
      if (sentAtStop < 0) {
        // L'autre serveur a reçu « Arrêter » : seul l'état en base change (rien dans la mémoire de celui-ci)
        job().status = "CANCELLING";
        sentAtStop = maps.calls.length;
      }
      return maps.polls.length < 3
        ? Response.json({ id, status: "Pending" })
        : Response.json({ id, status: "Success", data: [[{ name: "Toitures Autre Serveur", city: "Drummondville", phone: "819-499-0010", type: "Entrepreneur en toiture", place_id: "place_autre", reviews: 40 }]] });
    },
  });
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "Drummondville", target: 500, start: false });
    await runDiscoveryWorker();
    assert.equal(maps.calls.length, sentAtStop, "aucun envoi après « Arrêter » sur l'autre serveur");
    assert.equal(tasks()[0].status, "CANCELLED");
    assert.ok(prospects().some((p) => p.companyName === "Toitures Autre Serveur"), "la ville déjà payée est enregistrée");
    assert.equal(job().status, "CANCELLED");
  } finally {
    delete process.env.OUTSCRAPER_POLL_MS;
    maps.restore();
  }
});

test("filtre par ville : % et _ comparés tels quels (likeLiteral)", async () => {
  reset();
  db._tables.prospect = [
    { id: "a", workspaceId: "ws", companyName: "A", city: "Saint_X", archivedAt: null },
    { id: "b", workspaceId: "ws", companyName: "B", city: "SaintAX", archivedAt: null },
    { id: "c", workspaceId: "ws", companyName: "C", city: "100% Ville", archivedAt: null },
    { id: "d", workspaceId: "ws", companyName: "D", city: "100 Villes", archivedAt: null },
  ];
  const { prisma } = await import("../src/lib/db");
  const ids = async (city: string) => (await prisma.prospect.findMany({ where: { city: { equals: likeLiteral(city), mode: "insensitive" } }, select: { id: true } })).map((p) => p.id);
  assert.deepEqual(await ids("saint_x"), ["a"]);
  assert.deepEqual(await ids("100% ville"), ["c"]);
});

test("deux serveurs en même temps : jamais deux villes du même travail en cours, rien n'est payé deux fois", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, start: false });
    // Deux serveurs lancent leur travailleur à la même minute
    await Promise.all([runDiscoveryWorker(), runDiscoveryWorker()]);
    assert.deepEqual(tasks().map((t) => t.status), ["DONE", "DONE"]);
    assert.equal(job().status, "DONE");
    const keys = maps.calls.map((c) => `${c.query}|${c.skip}`);
    assert.equal(new Set(keys).size, keys.length, "aucune recherche envoyée deux fois");
  } finally {
    maps.restore();
  }
});

test("autre serveur qui prend une ville pile entre la vérification et la prise : jamais deux villes du même travail en cours", async () => {
  reset({ cities: ["Drummondville", "Victoriaville"] });
  const maps = installFakeMaps(world);
  try {
    await enqueueDiscovery({ workspaceId: "ws", city: "all", target: 500, start: false });
    const [t0, t1] = tasks();
    let raced = false;
    db._after["discoveryTask.count"] = (a) => {
      const w = (a as { where?: { status?: string } })?.where;
      // Ce serveur vient de lire « aucune ville en cours » ; l'autre serveur prend la 1re ville à cet instant
      if (!raced && w?.status === "RUNNING") { raced = true; Object.assign(t0, { status: "RUNNING", attempts: 1, lockedUntil: new Date(Date.now() + TASK_LEASE_MS) }); }
    };
    try {
      await runDiscoveryWorker();
    } finally {
      delete db._after["discoveryTask.count"];
    }
    assert.ok(raced);
    assert.equal(t1.status, "PENDING", "la 2e ville attend : une seule ville en cours par travail");
    assert.equal(maps.calls.length, 0, "rien n'est cherché en double");
  } finally {
    maps.restore();
  }
});

run("Découverte — file persistante");
