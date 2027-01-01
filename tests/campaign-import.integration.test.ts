/**
 * Import d'une liste (CSV, Google Sheets) à la création d'une campagne : colonnes, nettoyage, doublons.
 * Run with: npx tsx tests/campaign-import.integration.test.ts
 */
import assert from "node:assert/strict";
import Papa from "papaparse";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { cleanProspect, decodeCsv, firstNameOf, googleSheetCsvUrl, guessMapping, mapRows, splitHeader } from "../src/lib/sheet-import";
import { importIntoCampaign } from "../src/lib/campaign-import";

const db = installFakePrisma();
const read = (csv: string) => {
  const { columns, rows } = splitHeader(Papa.parse<string[]>(csv, { skipEmptyLines: true }).data);
  const mapping = guessMapping(columns, rows);
  return { columns, mapping, ...mapRows(columns, rows, mapping) };
};
const seed = (prospects: Record<string, unknown>[] = [], keywords: string[] = []) => {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.appSettings = [{ id: "s", workspaceId: "ws", data: { targeting: { blockedKeywords: keywords } } }];
  const empty = { city: null, email: null, emailGuessed: false, phone: null, website: null, address: null, industry: null, reviewCount: null, googleMapsUrl: null, linkedinUrl: null, ownerName: null, notes: null, competitorCrm: null, status: "NEW", archivedAt: null };
  db._tables.prospect = prospects.map((p) => ({ ...empty, workspaceId: "ws", ...p }));
};
const linked = () => (db._tables.campaignContact ?? []).map((c) => c.prospectId);

test("fichier français avec « ; » : chaque colonne au bon endroit", () => {
  const r = read("Nom de l'entreprise;Prénom;Nom;Courriel;Téléphone;Ville;Site web;Nb d'avis;Budget\nToitures Roy;Luc;Roy;INFO@Roy.ca;8195551234;Québec;roy.ca;42;5000 $");
  assert.deepEqual(r.mapping, ["companyName", "firstName", "lastName", "email", "phone", "city", "website", "reviewCount", "notes"]);
  const p = r.prospects[0];
  assert.deepEqual([p.companyName, p.ownerName, p.ownerFirstName, p.email, p.phone, p.city, p.website, p.reviewCount, p.notes],
    ["Toitures Roy", "Luc Roy", "Luc", "info@roy.ca", "(819) 555-1234", "Québec", "https://roy.ca", 42, "Budget : 5000 $"]);
});

test("export anglais (Apollo) : « Title » = poste seulement si l'entreprise a sa colonne, statut du courriel pas pris pour un courriel", () => {
  const { mapping } = read("First Name,Last Name,Company,Email Status,Email,Company Phone,# Employees,Company City\nA,B,C inc,Verified,a@c.ca,819-555-0000,12,Laval");
  assert.deepEqual(mapping, ["firstName", "lastName", "companyName", "notes", "email", "phone", "notes", "city"]);
  assert.deepEqual(read("Nom,Ville\nABC,Laval").mapping, ["companyName", "city"]);
  assert.deepEqual(read("Nom,Entreprise\nLuc Roy,ABC").mapping, ["ownerName", "companyName"]);
});

test("sans ligne de titres : la première entreprise n'est pas perdue", () => {
  const r = read("ABC,info@abc.ca,819 555-1111\nDEF,info@def.ca,819 555-2222");
  assert.deepEqual(r.mapping, ["notes", "email", "phone"]);
  assert.equal(r.withoutName, 2);
  assert.equal(mapRows(r.columns, [["ABC", "info@abc.ca", ""]], ["companyName", "email", ""]).prospects.length, 1);
});

test("accents d'un CSV Excel (Windows-1252) et UTF-8 conservés", () => {
  assert.equal(decodeCsv(Uint8Array.from([0x51, 0x75, 0xe9]).buffer), "Qué");
  assert.equal(decodeCsv(new TextEncoder().encode("\uFEFFQué").buffer as ArrayBuffer), "Qué");
});

test("valeurs invalides dans les notes, deux courriels séparés, nettoyage stable", () => {
  const p = cleanProspect({ companyName: "X", email: "a@x.ca; b@x.ca", phone: "à venir", website: "aucun" })!;
  assert.deepEqual([p.email, p.secondaryEmail, p.phone, p.website], ["a@x.ca", "b@x.ca", null, null]);
  assert.equal(p.notes, "Téléphone : à venir | Site web : aucun");
  assert.deepEqual(cleanProspect(p), p);
  assert.equal(cleanProspect({ companyName: " " }), null);
});

test("prénom de la salutation : seulement une vraie personne", () => {
  assert.equal(firstNameOf("Jean-Guy Roy"), "Jean-Guy");
  assert.equal(firstNameOf("Roy, Luc"), "Luc");
  for (const n of ["Service à la clientèle", "M. Tremblay", "Info"]) assert.equal(firstNameOf(n), null, n);
});

test("lien Google Sheets : onglet gardé, autres sites refusés", () => {
  assert.equal(googleSheetCsvUrl("https://docs.google.com/spreadsheets/d/AbC_1-2/edit?gid=55#gid=55"), "https://docs.google.com/spreadsheets/d/AbC_1-2/export?format=csv&gid=55");
  assert.equal(googleSheetCsvUrl("https://docs.google.com/spreadsheets/d/AbC/edit?usp=sharing"), "https://docs.google.com/spreadsheets/d/AbC/export?format=csv");
  for (const bad of ["https://evil.com/spreadsheets/d/AbC", "https://docs.google.com.evil.com/spreadsheets/d/a", "http://localhost/", "abc"]) assert.equal(googleSheetCsvUrl(bad), null);
});

test("nouveaux prospects créés comme les autres et ajoutés à la campagne", async () => {
  seed();
  const r = await importIntoCampaign("ws", "c1", [{ companyName: "Roy", city: "Laval", email: "a@roy.ca", ownerName: "Luc Roy" }, { companyName: "Sans courriel" }, {}]);
  assert.deepEqual([r.created, r.existing, r.invalid], [2, 0, 1]);
  const [a, b] = db._tables.prospect;
  assert.deepEqual([a.workspaceId, a.status, a.source, a.leadScore, a.ownerFirstName, a.ownerConfidence], ["ws", "ENRICHED", "import", 25, "Luc", "high"]);
  assert.equal(b.status, "NEW");
  assert.deepEqual(linked(), [a.id, b.id]);
});

test("prospect déjà là : ajouté à la campagne sans doublon, champs vides complétés, données gardées", async () => {
  seed([
    { id: "p1", companyName: "ROY", city: "Laval", email: "vrai@roy.ca", phone: null },
    { id: "p2", companyName: "Dubé", city: "Laval", email: "info@dube.ca", emailGuessed: true },
    { id: "autre", workspaceId: "ws2", companyName: "Caron", city: "Laval" },
  ]);
  const rows = [
    { companyName: "Roy", city: "laval", email: "autre@roy.ca", phone: "8195551234", notes: "Budget : 5000 $" },
    { companyName: "Dube", city: "Laval", email: "marc@dube.ca" },
    { companyName: "Caron", city: "Laval" },
  ];
  const r = await importIntoCampaign("ws", "c1", rows);
  assert.deepEqual([r.created, r.existing], [1, 2]);
  const [p1, p2] = db._tables.prospect;
  assert.deepEqual([p1.email, p1.phone, p1.notes], ["vrai@roy.ca", "(819) 555-1234", "Budget : 5000 $"]);
  assert.deepEqual([p2.email, p2.emailGuessed, p2.status], ["marc@dube.ca", false, "ENRICHED"]);
  assert.ok(!linked().includes("autre"), "jamais le prospect d'un autre compte");
  // Relance du même fichier : rien en double
  const again = await importIntoCampaign("ws", "c1", rows);
  assert.deepEqual([again.created, again.existing], [0, 3]);
  assert.equal(linked().length, 3);
  assert.equal(db._tables.prospect.length, 4);
});

test("lignes répétées, archivés et mots-clés bloqués ignorés ; succursales gardées", async () => {
  seed([{ id: "arch", companyName: "Vieux", city: "Laval", archivedAt: new Date() }], ["Plomberie"]);
  const r = await importIntoCampaign("ws", "c1", [
    { companyName: "Vieux", city: "Laval" },
    { companyName: "Plomberie Z" },
    { companyName: "Franchise Laval", email: "laval@f.ca", website: "f.ca" },
    { companyName: "Franchise Gatineau", email: "gatineau@f.ca", website: "f.ca" },
    { companyName: "Franchise Laval", email: "autre@f.ca" },
  ]);
  assert.deepEqual([r.created, r.archived, r.blocked, r.repeated], [2, 1, 1, 1]);
});

run("Import dans une campagne");
