/**
 * Banc d'essai de la découverte avec API simulées (Google Maps / Outscraper + sites web simulés, Prisma simulé).
 * Compare l'ANCIEN plan de recherche (mots-clés seulement, 20 résultats, pas de voisines) au mode ÉCONOMIQUE
 * (catégories Google, profondeur adaptative, municipalités voisines, rattrapage des catégories génériques)
 * sur un monde qui ressemble au cas « toiture à Drummondville ».
 * Run with: npx tsx tests/discovery-coverage.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { installFakeMaps, roofingWorld, type Biz } from "./helpers/fake-maps";
import {
  searchCity, processCity, buildCityQueries, ECONOMIC_PLAN, LEGACY_PLAN,
  type CityContext, type TargetingSettings, type SearchPlan,
} from "../src/lib/discovery";
import { dictionaryCategories, expandSearchTerms } from "../src/lib/discovery-terms";
import { targetCityFor, neighbourMunicipalities } from "../src/lib/geo-qc";
import { matchesGroundTruth } from "../src/lib/discovery-queue";

process.env.OUTSCRAPER_API_KEY = "test";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GOOGLE_PLACES_API_KEY;
const db = installFakePrisma();

const KEYWORDS = ["toiture", "couvreur", "bardeaux"];
const TARGETING: TargetingSettings = {
  keywords: KEYWORDS,
  blockedKeywords: ["bâtiment", "matériaux de construction"],
  cities: ["Drummondville", "Victoriaville"],
  searchQueries: [],
  region: "CA",
  maxQueriesPerCity: 20,
};

function ctxFor(plan: SearchPlan, terms: string[]): CityContext {
  return {
    workspaceId: "ws",
    city: "Drummondville",
    settings: TARGETING,
    terms,
    targetCities: TARGETING.cities,
    plan,
    isCancelled: () => false,
    ignoreExisting: true,
  };
}

const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

async function measure(plan: SearchPlan, terms: string[], world: Biz[]) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  const maps = installFakeMaps(world);
  try {
    const ctx = ctxFor(plan, terms);
    const search = await searchCity(ctx);
    const out = await processCity(ctx, search, { dryRun: true });
    const keptNames = new Set(out.kept.map((k) => k.name));
    const roofers = world.filter((b) => b.roofer);
    const inZone = roofers.filter((b) => b.zone === "Drummondville");
    return {
      out,
      search,
      calls: maps.calls.length,
      billed: maps.billed(),
      recallCity: inZone.filter((b) => keptNames.has(b.name)).length / inZone.length,
      recallAll: roofers.filter((b) => keptNames.has(b.name)).length / roofers.length,
      underCity: out.kept.filter((k) => k.searchCity === "Drummondville").length,
      noiseKept: world.filter((b) => !b.roofer && keptNames.has(b.name)).map((b) => b.name),
    };
  } finally {
    maps.restore();
  }
}

test("catégories Google du métier : « Entrepreneur en toiture » d'abord, sans doubler un mot-clé tapé", async () => {
  assert.deepEqual(dictionaryCategories(["toiture", "couvreur"]), ["Entrepreneur en toiture", "Roofing contractor"]);
  const { terms, added } = await expandSearchTerms("ws", KEYWORDS, true);
  assert.deepEqual(added, ["Entrepreneur en toiture", "Roofing contractor"], "au plus 2 ajoutées (mode économique)");
  assert.deepEqual(terms, ["Entrepreneur en toiture", "Roofing contractor", ...KEYWORDS]);
  assert.deepEqual((await expandSearchTerms("ws", KEYWORDS, false)).terms, KEYWORDS, "désactivé = comportement d'avant");
});

test("catégories : un signal doit commencer un mot (« entretoit » n'est pas de la toiture)", async () => {
  // Mots-clés réels de la campagne « Isolation » (2026-12-02) : « entretoit » ajoutait « Entrepreneur en toiture » + « Couvreur »
  const ISOLATION = ["isolation", "entrepreneur en isolation", "isolation de grenier / d'entretoit", "laine soufflée", "cellulose",
    "uréthane giclé", "isolation thermique", "insulation contractor", "attic insulation", "spray foam", "blown-in insulation"];
  const cats = dictionaryCategories(ISOLATION);
  assert.ok(!cats.some((c) => /toiture|couvreur|roofing/i.test(c)), cats.join(", "));
  // « insulation contractor » est tapé ; la vraie catégorie Google française (« Entrepreneur en calorifugeage ») est ajoutée
  assert.deepEqual((await expandSearchTerms("ws", ISOLATION, true)).added, ["Entrepreneur en calorifugeage"]);
  assert.deepEqual(dictionaryCategories(["isolation d'entretoit"]), ["Entrepreneur en calorifugeage", "Insulation contractor"]);
  assert.deepEqual(dictionaryCategories(["déménagement"]), ["Entreprise de déménagement", "Moving company"], "« menage » dans « déménagement » n'est pas du ménage");
  // Les débuts de mot marchent toujours (tiret, apostrophe, préfixe)
  assert.deepEqual(dictionaryCategories(["sous-toiture"]), ["Entrepreneur en toiture", "Couvreur", "Roofing contractor"]);
  assert.deepEqual(dictionaryCategories(["l'élagage"]), ["Service d'élagage", "Tree service"]);
});

test("isolation : « Entrepreneur en calorifugeage » (catégorie Google des isolateurs) est gardé, pas rejeté", async () => {
  // Cas réel (2026-12-02, Drummondville) : Isolation PL, Isolation Drummond… rejetés « catégorie sans rapport avec le Ciblage »
  const ISOLATION = ["isolation", "entrepreneur en isolation", "laine soufflée", "insulation contractor"];
  const settings: TargetingSettings = { ...TARGETING, keywords: ISOLATION, blockedKeywords: ["magasin de laine"] };
  const isolateur = (name: string, extra: Partial<Biz> = {}): Biz => ({
    name, zone: "Drummondville", city: "Saint-Cyrille-de-Wendover", category: "Entrepreneur en calorifugeage",
    subtypes: "Entrepreneur en calorifugeage, Service d'imperméabilisation", terms: ["isolation", "calorifugeage"],
    phone: `819-555-${String(1000 + name.length).slice(-4)}`, reviews: 30, roofer: true, ...extra,
  });
  const world: Biz[] = [
    isolateur("Isolation PL Inc."),
    isolateur("Isolation Drummond", { phone: "819-555-2001" }),
    isolateur("Gosselin Isolation Inc", { phone: "819-555-2002" }),
    { name: "Les Laines Biscotte", zone: "Drummondville", city: "Drummondville", category: "Magasin de laine", terms: ["laine"], phone: "819-555-2003", reviews: 12, roofer: false },
    { name: "Toitures Bernier", zone: "Drummondville", city: "Drummondville", category: "Entrepreneur en toiture", terms: ["isolation"], phone: "819-555-2004", reviews: 20, roofer: false },
  ];
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  const maps = installFakeMaps(world);
  try {
    const { terms, added } = await expandSearchTerms("ws", ISOLATION, true);
    assert.deepEqual(added, ["Entrepreneur en calorifugeage"]);
    const ctx: CityContext = { ...ctxFor(ECONOMIC_PLAN, terms), settings };
    const search = await searchCity(ctx);
    assert.match(fold(maps.calls[0]?.query ?? ""), /^entrepreneur en calorifugeage/, "la catégorie Google est cherchée en premier");
    const out = await processCity(ctx, search, { dryRun: true });
    const kept = new Set(out.kept.map((k) => k.name));
    for (const n of ["Isolation PL Inc.", "Isolation Drummond", "Gosselin Isolation Inc"]) assert.ok(kept.has(n), `${n} gardé ; rejets : ${JSON.stringify(out.rejections.map((r) => [r.companyName, r.stage]))}`);
    assert.ok(!kept.has("Les Laines Biscotte") && !kept.has("Toitures Bernier"), [...kept].join(", "));
    // Sans catégories automatiques (mots-clés tapés seulement) : le filtre reconnaît quand même « calorifugeage »
    for (const k of Object.keys(db._tables)) delete db._tables[k];
    const manual: CityContext = { ...ctxFor(ECONOMIC_PLAN, ISOLATION), settings };
    const out2 = await processCity(manual, await searchCity(manual), { dryRun: true });
    const kept2 = new Set(out2.kept.map((k) => k.name));
    for (const n of ["Isolation PL Inc.", "Isolation Drummond", "Gosselin Isolation Inc"]) assert.ok(kept2.has(n), `${n} gardé sans catégories auto ; rejets : ${JSON.stringify(out2.rejections.map((r) => [r.companyName, r.stage]))}`);
  } finally {
    maps.restore();
  }
});

test("ville ciblée : Saint-Nicéphore → Drummondville, Chicoutimi → Saguenay ; une ville lointaine garde la sienne", () => {
  assert.equal(targetCityFor("Saint-Nicéphore", ["Drummondville"], "Drummondville"), "Drummondville");
  assert.equal(targetCityFor("Chicoutimi", ["Saguenay"], "Saguenay"), "Saguenay");
  assert.equal(targetCityFor("Saint-Lucien", ["Drummondville", "Victoriaville"], "Drummondville"), "Drummondville");
  assert.equal(targetCityFor("Montréal", ["Drummondville"], "Drummondville"), null, "un couvreur de Montréal n'est pas rangé sous Drummondville");
  assert.equal(targetCityFor("Lieu-inconnu-xyz", ["Drummondville"], "Drummondville"), "Drummondville");
});

test("voisines : seulement autour des villes < 150 000 hab., jamais une ville déjà ciblée", () => {
  const n = neighbourMunicipalities("Drummondville", { exclude: ["Victoriaville"] }).map((m) => m.name);
  assert.ok(n.includes("Saint-Lucien") && n.includes("Wickham"), n.join(", "));
  assert.ok(n.length <= 6);
  const q = buildCityQueries("Drummondville", TARGETING, ["Entrepreneur en toiture", "Roofing contractor", ...KEYWORDS], ECONOMIC_PLAN, TARGETING.cities);
  assert.equal(q.filter((x) => x.kind === "main").length, 5);
  assert.ok(q.filter((x) => x.kind === "neighbour").every((x) => x.term === "Entrepreneur en toiture" || x.term === "Roofing contractor"), "2 premiers termes seulement");
  const big = buildCityQueries("Montréal", TARGETING, KEYWORDS, ECONOMIC_PLAN, ["Montréal"]);
  assert.equal(big.filter((x) => x.kind === "neighbour").length, 0, "Montréal (> 150 k) : pas de voisines");
  const legacy = buildCityQueries("Drummondville", TARGETING, KEYWORDS, LEGACY_PLAN, TARGETING.cities);
  assert.deepEqual(legacy.map((x) => x.query), ["toiture Drummondville", "couvreur Drummondville", "bardeaux Drummondville"]);
});

test("BANC D'ESSAI simulé — toiture Drummondville : ancien plan vs mode économique", async () => {
  const world = roofingWorld();
  const before = await measure(LEGACY_PLAN, KEYWORDS, world);
  const { terms } = await expandSearchTerms("ws", KEYWORDS, true);
  const after = await measure(ECONOMIC_PLAN, terms, world);
  const row = (label: string, m: typeof before) =>
    `${label.padEnd(10)} recherches ${String(m.calls).padStart(2)} | résultats facturés ${String(m.billed).padStart(3)} (${(m.billed * 0.003).toFixed(2)} $) | ` +
    `couvreurs de la ville ${Math.round(m.recallCity * 100)} % | avec voisines ${Math.round(m.recallAll * 100)} % | sous « Drummondville » ${m.underCity} | bruit gardé ${m.noiseKept.length}`;
  console.log(`   ${row("avant", before)}\n   ${row("après", after)}`);

  assert.ok(before.recallCity < 0.8, `l'ancien plan rate des couvreurs (${before.recallCity})`);
  assert.ok(after.recallCity >= 0.95, `mode économique : ≥ 95 % des couvreurs de la ville (${after.recallCity})`);
  assert.ok(after.recallAll > before.recallAll + 0.2);
  assert.deepEqual(after.noiseKept, [], "aucun fournisseur ni rénovateur de cuisines gardé");
  assert.ok(after.billed < 250, `coût contenu (${after.billed} résultats)`);
  // Secteur Saint-Nicéphore : rangé sous Drummondville
  const nicephore = after.out.kept.filter((k) => k.city === "Saint-Nicéphore");
  assert.equal(nicephore.length, 4);
  assert.ok(nicephore.every((k) => k.searchCity === "Drummondville"));
  // Voisines trouvées et rattachées à la ville ciblée
  const lucien = after.out.kept.filter((k) => k.city === "Saint-Lucien");
  assert.equal(lucien.length, 2);
  assert.ok(lucien.every((k) => k.searchCity === "Drummondville"));
  // Pages suivantes payées seulement là où elles rapportent
  assert.ok(after.search.queries.some((q) => q.pages > 1), "au moins une 2e page");
  assert.ok(after.search.queries.filter((q) => q.kind === "neighbour").every((q) => q.pages === 1), "jamais de 2e page pour une voisine");
});

test("rattrapage des catégories génériques : le nom ou le site prouve le métier, sinon rejet motivé", async () => {
  const world = roofingWorld();
  const { terms } = await expandSearchTerms("ws", KEYWORDS, true);
  const m = await measure(ECONOMIC_PLAN, terms, world);
  const kept = new Set(m.out.kept.map((k) => k.name));
  assert.ok(kept.has("Toitures Générales Laroche"), "le nom prouve le métier");
  assert.ok(kept.has("Construction Beaulieu"), "le site parle de toiture");
  const gagne = m.out.rejections.find((r) => r.companyName === "Rénovations Gagné");
  assert.equal(gagne?.stage, "categorie_generique", JSON.stringify(gagne));
  // Avant : tous les génériques rejetés
  const legacy = await measure(LEGACY_PLAN, KEYWORDS, world);
  assert.ok(!legacy.out.kept.some((k) => k.name === "Construction Beaulieu"));
  // Les fournisseurs : rejetés avec un motif lisible (onglet « Rejetés »)
  const supplier = m.out.rejections.find((r) => r.companyName.startsWith("Matériaux"));
  assert.ok(supplier && ["industrie", "categorie_google", "mot_bloque"].includes(supplier.stage), JSON.stringify(supplier));
});

test("mots bloqués : nom + catégorie principale seulement (« bâtiment » sur le site ne rejette plus un couvreur)", async () => {
  const world = roofingWorld().map((b) => (b.roofer ? { ...b, siteText: `${b.siteText} Licence de la Régie du bâtiment du Québec.` } : b));
  const { terms } = await expandSearchTerms("ws", KEYWORDS, true);
  const m = await measure(ECONOMIC_PLAN, terms, world);
  assert.ok(m.recallCity >= 0.95, String(m.recallCity));
  assert.ok(!m.out.rejections.some((r) => r.stage === "mot_bloque" && /toiture|couvreur/i.test(fold(r.companyName))));
});

test("liste de référence : correspondance par téléphone, site ou nom (« Les Toitures Daniel Inc. » = « Toitures Daniel »)", () => {
  const gt = { name: "Les Toitures Daniel Inc.", municipality: "Drummondville", phones: ["8194782144"], site: "toituresdaniel.com", inCity: true, within30km: true };
  assert.ok(matchesGroundTruth(gt, [{ name: "Toitures Daniel" }]));
  assert.ok(matchesGroundTruth(gt, [{ name: "Autre nom", phone: "+1 819-478-2144" }]));
  assert.ok(matchesGroundTruth(gt, [{ name: "X", website: "https://www.toituresdaniel.com/contact" }]));
  assert.ok(!matchesGroundTruth(gt, [{ name: "Toitures Drummond" }]));
});

// En dernier : l'API qui ignore « skipPlaces » coupe les pages suivantes pour toute la suite du processus
test("pagination non prise en charge par l'API : détectée, plus jamais repayée", async () => {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  const maps = installFakeMaps(roofingWorld(), { ignoreSkip: true });
  try {
    const { terms } = await expandSearchTerms("ws", KEYWORDS, true);
    const ctx = ctxFor(ECONOMIC_PLAN, terms);
    await searchCity(ctx);
    const secondPages = maps.calls.filter((c) => c.query.includes("Drummondville") && maps.calls.filter((d) => d.query === c.query).length > 1);
    assert.ok(secondPages.length <= 2, `une seule 2e page tentée (${secondPages.length})`);
  } finally {
    maps.restore();
  }
});

run("Découverte — banc d'essai avec API simulées");
