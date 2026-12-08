/**
 * Découverte : entreprises « zone desservie » (sans adresse publique) que la recherche Outscraper par mot-clé ne renvoie
 * jamais (cas réels : Isolation Héroux et Fils, Isolation Chemco à Drummondville).
 * Recherche Google par identifiants (gratuite), fiches Outscraper achetées pour les inconnues seulement.
 * Run with: npx tsx tests/discovery-places.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import {
  searchCity, processCity, buildPageCache, queryKey, resetPlacesState, ECONOMIC_PLAN, PLACES_IDS_FIELD_MASK,
  type CityContext, type TargetingSettings, type CitySearch,
} from "../src/lib/discovery";
import { fetchRecentReviews } from "../src/lib/reviews";

process.env.OUTSCRAPER_API_KEY = "test-outscraper";
delete process.env.ANTHROPIC_API_KEY;
const db = installFakePrisma();

const TARGETING: TargetingSettings = {
  keywords: ["isolation"],
  blockedKeywords: [],
  cities: ["Drummondville"],
  searchQueries: [],
  region: "CA",
  maxQueriesPerCity: 20,
};

interface Place {
  id: string;
  name: string;
  /** « drummond » = ville ciblée ; « voisine » = municipalités voisines */
  zone: "drummond" | "voisine";
  city?: string;
  address?: string;
  postal?: string;
  phone: string;
  website: string;
  /** Renvoyée par la recherche Outscraper par mot-clé (false = « zone desservie », Google seulement) */
  byKeyword: boolean;
}

const SITE = "Isolation résidentielle et commerciale : laine soufflée, cellulose, uréthane giclé, isolation de grenier et d'entretoit. Estimation gratuite, licence RBQ, partout dans la région.";
const WORLD: Place[] = [
  { id: "ChIJdrummond", name: "Isolation Drummond inc.", zone: "drummond", city: "Drummondville", address: "100 rue Lindsay, Drummondville, QC J2B 1G6", postal: "J2B 1G6", phone: "819-477-1000", website: "https://isodrummond.ca", byKeyword: true },
  { id: "ChIJconfort", name: "Isolation Confort Plus", zone: "drummond", city: "Drummondville", address: "200 boul. Saint-Joseph, Drummondville, QC J2C 2B3", postal: "J2C 2B3", phone: "819-477-2000", website: "https://confortplus.ca", byKeyword: true },
  // Hors Québec : Outscraper la renvoie quand même pour « isolation Drummondville » (cas réel : RPM Toronto)
  { id: "ChIJrpm", name: "Isolation RPM", zone: "drummond", city: "Toronto", address: "100 King St W, Toronto, ON M5X 1A9", postal: "M5X 1A9", phone: "416-555-0100", website: "https://rpm-insulation.ca", byKeyword: true },
  // Zones desservies : jamais renvoyées par la recherche par mot-clé
  { id: "ChIJheroux", name: "Isolation Héroux et Fils", zone: "drummond", phone: "819-472-3000", website: "https://isolationheroux.ca", byKeyword: false },
  { id: "ChIJchemco", name: "Isolation Chemco", zone: "drummond", phone: "819-472-4000", website: "https://isolationchemco.ca", byKeyword: false },
  { id: "ChIJvoisine", name: "Isolation des Bois-Francs", zone: "voisine", phone: "819-357-5000", website: "https://isoboisfrancs.ca", byKeyword: false },
];

const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const zoneOf = (q: string): Place["zone"] => (fold(q).includes("drummondville") ? "drummond" : "voisine");

interface Fake {
  keyword: string[];
  /** Identifiants achetés chez Outscraper (un par fiche) */
  bought: string[];
  google: { textQuery: string; mask: string; sab: unknown; bias: boolean }[];
  restore(): void;
}

function installFake(opts: { outscraperFails?: boolean; googleStatus?: number } = {}): Fake {
  const original = globalThis.fetch;
  const f: Fake = { keyword: [], bought: [], google: [], restore: () => { globalThis.fetch = original; } };
  const record = (p: Place) => ({
    name: p.name, city: p.city, full_address: p.address, postal_code: p.postal, country_code: "CA", phone: p.phone, site: p.website,
    type: "Entrepreneur en calorifugeage", reviews: 25, place_id: p.id, location_link: `https://maps.google.com/?cid=${p.id}`,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://places.googleapis.com/v1/places:searchText")) {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      f.google.push({ textQuery: body.textQuery, mask: headers.get("X-Goog-FieldMask") ?? "", sab: body.includePureServiceAreaBusinesses, bias: !!body.locationBias });
      if (opts.googleStatus) return new Response("refusé", { status: opts.googleStatus });
      const zone = zoneOf(body.textQuery);
      return Response.json({ places: WORLD.filter((p) => p.zone === zone).map((p) => ({ id: p.id })) });
    }
    if (url.startsWith("https://api.outscraper.cloud/google-maps-search")) {
      const queries = new URL(url).searchParams.getAll("query");
      if (queries.every((q) => q.startsWith("ChIJ"))) {
        f.bought.push(...queries);
        return Response.json({ data: queries.map((id) => { const p = WORLD.find((w) => w.id === id); return p ? [record(p)] : []; }) });
      }
      f.keyword.push(queries[0]);
      if (opts.outscraperFails) return new Response("erreur interne", { status: 500 });
      const zone = zoneOf(queries[0]);
      return Response.json({ data: [WORLD.filter((p) => p.byKeyword && p.zone === zone).map(record)] });
    }
    if (url.startsWith("https://api.outscraper.cloud/")) return Response.json({ data: [] }); // avis : aucun
    const site = WORLD.find((p) => url.startsWith(p.website));
    if (site) return new Response(`<html><head><title>${site.name}</title></head><body><h1>${site.name}</h1><p>${SITE}</p><p>${SITE}</p></body></html>`, { status: 200, headers: { "content-type": "text/html" } });
    return new Response("introuvable", { status: 404 });
  }) as typeof fetch;
  return f;
}

function ctxFor(extra: Partial<CityContext> = {}): CityContext {
  return {
    workspaceId: "ws",
    city: "Drummondville",
    settings: TARGETING,
    terms: ["isolation"],
    targetCities: TARGETING.cities,
    plan: ECONOMIC_PLAN,
    isCancelled: () => false,
    ...extra,
  };
}

function reset(placesKey: string | null = "test-google") {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  resetPlacesState();
  if (placesKey) process.env.GOOGLE_PLACES_API_KEY = placesKey;
  else delete process.env.GOOGLE_PLACES_API_KEY;
}

async function discover(extra: Partial<CityContext> = {}, fakeOpts: Parameters<typeof installFake>[0] = {}) {
  const fake = installFake(fakeOpts);
  try {
    const ctx = ctxFor(extra);
    const search = await searchCity(ctx);
    const out = await processCity(ctx, search, { dryRun: true });
    return { fake, search, out };
  } finally {
    fake.restore();
  }
}

test("zone desservie : trouvée par Google, achetée une seule fois, rattachée à la ville cherchée", async () => {
  reset();
  const { fake, out } = await discover();
  const kept = new Map(out.kept.map((k) => [k.placeId, k]));
  for (const id of ["ChIJheroux", "ChIJchemco"]) {
    assert.ok(kept.has(id), `${id} gardée (gardées : ${[...kept.keys()].join(", ")})`);
    assert.equal(kept.get(id)!.city, "Drummondville");
    assert.equal(kept.get(id)!.searchCity, "Drummondville");
  }
  assert.ok(kept.has("ChIJvoisine"), "zone desservie des municipalités voisines aussi");
  // Inconnues seulement : jamais une fiche déjà renvoyée par Outscraper, jamais deux fois la même (recherches en parallèle)
  assert.ok(!fake.bought.some((id) => ["ChIJdrummond", "ChIJconfort", "ChIJrpm"].includes(id)), fake.bought.join(", "));
  assert.deepEqual([...fake.bought].sort(), ["ChIJchemco", "ChIJheroux", "ChIJvoisine"]);
  assert.ok(fake.keyword.length > 1, "recherches Outscraper par mot-clé faites comme avant");
});

test("recherche Google : identifiants seulement (gratuit), zones desservies incluses, autour de la ville", async () => {
  reset();
  const { fake } = await discover();
  assert.ok(fake.google.length > 0);
  for (const g of fake.google) {
    assert.equal(g.mask, "places.id,nextPageToken", "tout autre champ rend la recherche payante");
    assert.equal(g.sab, true);
    assert.equal(g.bias, true);
  }
  assert.equal(PLACES_IDS_FIELD_MASK, "places.id,nextPageToken");
});

test("déjà dans la liste (même archivée) : pas rachetée", async () => {
  reset();
  db._tables.prospect = [
    { id: "p1", workspaceId: "ws", companyName: "Isolation Héroux et Fils", city: "Drummondville", googlePlaceId: "ChIJheroux", archivedAt: null },
    { id: "p2", workspaceId: "ws", companyName: "Isolation Chemco", city: "Drummondville", googlePlaceId: "ChIJchemco", archivedAt: new Date() },
  ];
  const { fake } = await discover();
  assert.deepEqual(fake.bought, ["ChIJvoisine"]);
});

test("rejetée lors d'une découverte précédente : fiche réutilisée sans repayer", async () => {
  reset();
  const old = { companyName: "Isolation Héroux et Fils", city: "Drummondville", placeId: "ChIJheroux", phone: "819-472-3000", website: "https://isolationheroux.ca",
    googleCategory: "Entrepreneur en calorifugeage", mainCategory: "Entrepreneur en calorifugeage", industry: "Entrepreneur en calorifugeage", source: "outscraper" };
  db._tables.discoveryRejection = [{ id: "r1", workspaceId: "ws", companyName: old.companyName, city: "Drummondville", stage: "categorie_google", reason: "ancien filtre", data: old, createdAt: new Date() }];
  const { fake, out } = await discover();
  assert.ok(!fake.bought.includes("ChIJheroux"), fake.bought.join(", "));
  assert.ok(out.kept.some((k) => k.placeId === "ChIJheroux"), "repassée dans les filtres d'aujourd'hui");
});

test("hors Québec : rejetée avec le motif (code postal de l'Ontario)", async () => {
  reset();
  const { out } = await discover();
  const rpm = out.rejections.find((r) => r.data.placeId === "ChIJrpm");
  assert.ok(rpm, "RPM rejetée");
  assert.equal(rpm!.stage, "hors_quebec");
  assert.match(rpm!.reason, /Hors Québec \(ON/);
  assert.ok(!out.kept.some((k) => k.placeId === "ChIJrpm"));
});

test("recherche en mémoire : seulement Google (aucune recherche Outscraper refaite), jamais remémorisée", async () => {
  reset();
  const recent = new Map([[queryKey("isolation Drummondville"), ["p-old"]]]);
  const { fake, search, out } = await discover({ memory: { recent } });
  assert.ok(!fake.keyword.some((q) => queryKey(q) === queryKey("isolation Drummondville")), "pas de recherche Outscraper payée");
  assert.ok(fake.google.some((g) => queryKey(g.textQuery) === queryKey("isolation Drummondville")), "passe Google faite");
  const stat = search.queries.find((q) => queryKey(q.query) === queryKey("isolation Drummondville"));
  assert.equal(stat?.kind, "places");
  assert.ok(out.kept.some((k) => k.placeId === "ChIJheroux"), "rattrapage des zones desservies sur une ville déjà cherchée");
  assert.ok(!out.perQuery.some((q) => queryKey(q.query) === queryKey("isolation Drummondville")), "mémoire non prolongée");
  assert.deepEqual(search.skipped.map((s) => s.query), ["isolation Drummondville"]);
});

test("sans clé Google : rien ne change (aucun appel Google, aucune fiche achetée)", async () => {
  reset(null);
  const { fake, out } = await discover();
  assert.equal(fake.google.length, 0);
  assert.equal(fake.bought.length, 0);
  assert.ok(!out.kept.some((k) => k.placeId === "ChIJheroux"));
});

test("banc d'essai (liste ignorée) : pas de passe Google", async () => {
  reset();
  const { fake } = await discover({ ignoreExisting: true });
  assert.equal(fake.google.length, 0);
  assert.equal(fake.bought.length, 0);
});

test("Outscraper en échec : aucun repli Google Places payant", async () => {
  reset();
  const { fake, search } = await discover({}, { outscraperFails: true });
  assert.ok(search.queries.some((q) => q.error), "échec signalé");
  assert.ok(fake.google.every((g) => g.mask === PLACES_IDS_FIELD_MASK), fake.google.map((g) => g.mask).join(" | "));
  assert.equal(fake.google.length, 0, "recherche en échec : pas de passe Google non plus (refaite à la prochaine découverte)");
});

test("clé Google refusée : la découverte continue, une seule ligne d'erreur, plus d'appel Google", async () => {
  reset();
  const { fake, out } = await discover({}, { googleStatus: 403 });
  assert.equal(fake.google.length, 1, "clé refusée : plus aucun appel ensuite");
  assert.equal(fake.bought.length, 0);
  assert.ok(out.kept.some((k) => k.placeId === "ChIJdrummond"), "recherche Outscraper gardée");
  assert.equal(out.errors.filter((e) => /zones desservies/.test(e)).length, 1, out.errors.join(" | "));
  assert.ok(out.perQuery.some((q) => queryKey(q.query) === queryKey("isolation Drummondville")), "recherche Outscraper mémorisée quand même");
});

test("prospect déjà connu sans identifiant Google : identifiant enregistré, sa fiche n'est plus jamais rachetée", async () => {
  reset();
  db._tables.prospect = [{ id: "p-heroux", workspaceId: "ws", companyName: "Isolation Héroux et Fils", city: "Drummondville", phone: "819-472-3000", googlePlaceId: null, archivedAt: null }];
  const run1 = installFake();
  try {
    const ctx = ctxFor();
    await processCity(ctx, await searchCity(ctx), { batchId: "b1" });
  } finally {
    run1.restore();
  }
  assert.ok(run1.bought.includes("ChIJheroux"), "1re fois : achetée (rien ne la reliait au prospect)");
  assert.equal(db._tables.prospect.find((p) => p.id === "p-heroux")?.googlePlaceId, "ChIJheroux");
  const { fake } = await discover();
  assert.ok(!fake.bought.includes("ChIJheroux"), fake.bought.join(", "));
});

test("reprise après redémarrage : fiches Google déjà payées relues, jamais rachetées", async () => {
  reset();
  const first = await discover();
  assert.ok(first.fake.bought.length > 0);
  const raw = JSON.parse(JSON.stringify(first.search)) as CitySearch;
  const { fake, out } = await discover({
    pageCache: buildPageCache(raw),
    finishedQueries: new Set(raw.queries.filter((q) => !q.error && !q.truncated).map((q) => q.query)),
  });
  assert.equal(fake.bought.length, 0, "aucune fiche rachetée");
  assert.equal(fake.keyword.length, 0, "aucune recherche Outscraper refaite");
  assert.equal(fake.google.length, 0, "aucune recherche Google refaite");
  assert.ok(out.kept.some((k) => k.placeId === "ChIJheroux"));
});

test("avis : jamais de recherche Google Places payante quand Outscraper est configuré", async () => {
  reset();
  const fake = installFake();
  try {
    await fetchRecentReviews("Isolation Drummond inc.", "Drummondville");
  } finally {
    fake.restore();
  }
  assert.equal(fake.google.length, 0);
});

run("Découverte — zones desservies (Google gratuit + fiches Outscraper des inconnues)");
