/**
 * « Arrêter » pendant l'enrichissement d'un prospect : aucune nouvelle recherche PAYÉE n'est envoyée
 * (Outscraper, Google Places, Serper, annuaires) ; l'ancien courriel réel n'est jamais perdu à cause de l'arrêt.
 * Prisma simulé, réseau simulé (fetch).
 * Run with: npx tsx tests/enrichment-stop.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { calculateLeadScore } from "../src/lib/lead-scoring";

process.env.OUTSCRAPER_API_KEY = "test";
process.env.SERPER_API_KEY = "test";
const db = installFakePrisma();

// Réseau simulé : les recherches payées sont comptées ; les sites ne répondent pas
const paid: string[] = [];
let onPaid: ((url: string) => void) | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (/outscraper|serper|places\.googleapis/.test(url)) {
    paid.push(url);
    onPaid?.(url);
    return new Response(JSON.stringify({ organic: [], data: [[]] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  throw new Error("fetch failed: ECONNREFUSED (site simulé hors ligne)");
}) as typeof fetch;

function reset(p: Record<string, unknown>) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Toitures Gagné", city: "Drummondville", status: "NEW", archivedAt: null, email: null, emailGuessed: false, website: null, phone: null, address: null, contactFormStatus: null, ...p }];
  paid.length = 0;
  onPaid = null;
}
const prospect = () => db._tables.prospect[0];

test("« Arrêter » déjà demandé : aucune recherche payée, prospect pas classé « sans site »", async () => {
  reset({});
  const { enrichOne } = await import("../src/lib/enrichment");
  await enrichOne("p1", { shouldStop: () => true });
  assert.deepEqual(paid, [], "aucune recherche Outscraper / Serper");
  assert.notEqual(prospect().contactFormStatus, "NO_WEBSITE", "« sans site » pas prouvé : recherche sautée");
});

test("sans arrêt : les recherches payées ont bien lieu (contrôle)", async () => {
  reset({});
  const { enrichOne } = await import("../src/lib/enrichment");
  await enrichOne("p1", { shouldStop: () => false });
  assert.ok(paid.some((u) => u.includes("outscraper")), "Outscraper appelé");
  assert.ok(paid.some((u) => u.includes("serper")), "Serper appelé");
});

test("approfondissement : « Arrêter » pendant les annuaires → plus d'annuaire, ancien courriel réel gardé", async () => {
  reset({ email: "jean@toituresgagne.ca", emailGuessed: false, emailStatus: "valid", website: "https://toituresgagne.ca" });
  let stop = false;
  onPaid = () => { stop = true; }; // l'arrêt arrive pendant la 1re recherche d'annuaire
  const { deepEnrichOne } = await import("../src/lib/enrichment");
  await deepEnrichOne("p1", { shouldStop: () => stop });
  assert.equal(paid.length, 1, `une seule recherche payée (celle déjà envoyée) : ${paid.length}`);
  assert.equal(prospect().email, "jean@toituresgagne.ca", "ancien courriel réel remis (pas la devinette info@)");
  assert.equal(prospect().emailGuessed, false);
  assert.equal(prospect().emailStatus, "valid");
  // Score recalculé avec le courriel réel (pas celui de la devinette) ; tentative coupée non comptée
  assert.equal(prospect().leadScore, calculateLeadScore(prospect() as Parameters<typeof calculateLeadScore>[0]));
  assert.equal(prospect().emailEnrichmentAttempts ?? 0, 0, "tentative coupée par l'arrêt : pas comptée");
});

test("approfondissement sans arrêt : la tentative est comptée une fois (contrôle)", async () => {
  reset({ email: "jean@toituresgagne.ca", emailGuessed: false, emailStatus: "invalid", website: "https://toituresgagne.ca" });
  const { deepEnrichOne } = await import("../src/lib/enrichment");
  await deepEnrichOne("p1", { shouldStop: () => false });
  assert.equal(prospect().emailEnrichmentAttempts, 1);
  assert.ok(paid.length >= 4, `annuaires cherchés : ${paid.length}`);
});

test("approfondissement : « Arrêter » déjà demandé → l'ancien courriel n'est même pas effacé", async () => {
  reset({ email: "info@toituresgagne.ca", emailGuessed: false, emailStatus: "valid", website: "https://toituresgagne.ca" });
  const { deepEnrichOne } = await import("../src/lib/enrichment");
  const writes: unknown[] = [];
  db._after["prospect.update"] = (a) => { writes.push(a); };
  try {
    await deepEnrichOne("p1", { shouldStop: () => true });
  } finally {
    delete db._after["prospect.update"];
  }
  assert.deepEqual(paid, []);
  assert.equal(writes.length, 0, "aucune écriture");
  assert.equal(prospect().email, "info@toituresgagne.ca");
});

run("Arrêt de l'enrichissement d'un prospect").finally(() => { globalThis.fetch = realFetch; });
