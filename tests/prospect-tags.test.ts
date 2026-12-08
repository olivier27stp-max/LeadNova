/**
 * Tags automatiques (Jobber, Sans site web, Sans formulaire) : calculés d'après la fiche, filtrables comme les autres.
 * Run with: npx tsx tests/prospect-tags.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { AUTO_TAGS, autoTagIds, autoTagWhere, isAutoTagId, newTagId } from "../src/lib/prospect-tags";
import { prisma } from "../src/lib/db";

const db = installFakePrisma();

const ROWS = [
  { id: "jobber-site", website: "https://a.ca", contactFormStatus: "HAS_FORM", competitorCrm: "Jobber", currentTool: null },
  { id: "jobber-appel", website: "https://b.ca", contactFormStatus: "HAS_FORM", competitorCrm: null, currentTool: "JOBBER" },
  { id: "housecall", website: "https://c.ca", contactFormStatus: "HAS_FORM", competitorCrm: "Housecall Pro", currentTool: "HOUSECALL" },
  { id: "sans-site-analyse", website: null, contactFormStatus: "NO_WEBSITE", competitorCrm: null, currentTool: null },
  { id: "sans-site-vide", website: "", contactFormStatus: null, competitorCrm: null, currentTool: null },
  { id: "sans-site-pas-analyse", website: null, contactFormStatus: null, competitorCrm: null, currentTool: null },
  { id: "sans-form", website: "https://d.ca", contactFormStatus: "NO_FORM", competitorCrm: null, currentTool: null },
  { id: "inaccessible", website: "https://e.ca", contactFormStatus: "UNREACHABLE", competitorCrm: null, currentTool: null },
  { id: "pas-analyse", website: "https://f.ca", contactFormStatus: null, competitorCrm: null, currentTool: null },
];

test("chaque fiche reçoit les bons tags automatiques", () => {
  const got = Object.fromEntries(ROWS.map((r) => [r.id, autoTagIds(r)]));
  assert.deepEqual(got, {
    "jobber-site": ["auto:jobber"],
    "jobber-appel": ["auto:jobber"],
    housecall: [],
    "sans-site-analyse": ["auto:no_website"],
    "sans-site-vide": ["auto:no_website"],
    "sans-site-pas-analyse": ["auto:no_website"],
    "sans-form": ["auto:no_form"],
    inaccessible: [],
    "pas-analyse": [],
  });
});

test("le filtre en base trouve exactement les fiches qui portent le tag", async () => {
  db._tables.prospect = ROWS.map((r) => ({ ...r, workspaceId: "ws", archivedAt: null }));
  for (const tag of AUTO_TAGS) {
    const where = autoTagWhere(tag.id);
    assert.ok(where, tag.id);
    const found = (await prisma.prospect.findMany({ where: where! })).map((p) => p.id).sort();
    const expected = ROWS.filter((r) => autoTagIds(r).includes(tag.id)).map((r) => r.id).sort();
    assert.deepEqual(found, expected, tag.name);
  }
});

test("identifiants : « auto:… » jamais confondus avec les tags du compte", () => {
  assert.deepEqual(AUTO_TAGS.map((t) => t.name), ["Jobber", "Sans site web", "Sans formulaire"]);
  assert.ok(AUTO_TAGS.every((t) => isAutoTagId(t.id)));
  assert.equal(isAutoTagId(newTagId()), false);
  assert.equal(autoTagWhere("auto:inconnu"), null);
});

run("Tags automatiques des prospects");
