/**
 * Page Appels : colonne « Info » → Pipeline, et colonne « Détails » (Prisma simulé).
 * Booked demo = « Closing call prévu », Closed = « Payant », Not interested = « Perdu », Follow up = rien.
 * Run with: npx tsx tests/call-info.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { applyCallInfo, callCard, isCallInfo, saveCallDetails, setCallFavorite } from "../src/lib/call-info";

const db = installFakePrisma();

function reset(prospect: Record<string, unknown> = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.prospect = [
    { id: "p1", workspaceId: "ws", companyName: "Lavage Pro", status: "CONTACTED", salesStage: null, callInfo: null, callDetails: null, ...prospect },
    { id: "pX", workspaceId: "autre", companyName: "Autre compte", status: "CONTACTED", salesStage: null, callInfo: null, callDetails: null },
  ];
}
const p1 = () => db._tables.prospect[0];
const stageLogs = () => (db._tables.activityLog ?? []).filter((l) => l.action === "sales_stage");
const set = (info: Parameters<typeof applyCallInfo>[0]["info"], workspaceId = "ws", prospectId = "p1") =>
  applyCallInfo({ workspaceId, prospectId, info });

test("Booked demo → « Closing call prévu »", async () => {
  reset({ salesStage: "POSITIVE_REPLY" });
  assert.deepEqual(await set("DEMO_BOOKED"), { callInfo: "DEMO_BOOKED", salesStage: "DEMO_BOOKED" });
  assert.equal(p1().callInfo, "DEMO_BOOKED");
  assert.equal(p1().salesStage, "DEMO_BOOKED");
  assert.deepEqual(stageLogs()[0].metadata, { from: "POSITIVE_REPLY", to: "DEMO_BOOKED" });
});

test("Closed → « Payant » (statut QUALIFIED)", async () => {
  reset();
  await set("CLOSED");
  assert.equal(p1().salesStage, "WON");
  assert.equal(p1().status, "QUALIFIED");
});

test("Not interested → « Perdu » ; Follow up → aucun déplacement", async () => {
  reset({ salesStage: "SETTING_BOOKED" });
  await set("NOT_INTERESTED");
  assert.equal(p1().salesStage, "LOST");
  reset({ salesStage: "SETTING_BOOKED" });
  await set("FOLLOW_UP");
  assert.equal(p1().callInfo, "FOLLOW_UP");
  assert.equal(p1().salesStage, "SETTING_BOOKED");
  assert.equal(stageLogs().length, 0);
});

test("jamais de recul : Payant reste Payant (Booked demo ou Not interested)", async () => {
  reset({ salesStage: "WON", status: "QUALIFIED" });
  await set("DEMO_BOOKED");
  assert.equal(p1().salesStage, "WON");
  await set("NOT_INTERESTED");
  assert.equal(p1().salesStage, "WON");
  assert.equal(stageLogs().length, 0);
  reset({ salesStage: "DEMO_DONE" });
  await set("DEMO_BOOKED");
  assert.equal(p1().salesStage, "DEMO_DONE", "closing call déjà fait : reste là");
});

test("choix à la main : un prospect Perdu revient avec Booked demo", async () => {
  reset({ salesStage: "LOST" });
  await set("DEMO_BOOKED");
  assert.equal(p1().salesStage, "DEMO_BOOKED");
});

test("le même choix deux fois : pas de doublon dans l'historique", async () => {
  reset();
  await set("DEMO_BOOKED");
  await set("DEMO_BOOKED");
  assert.equal(stageLogs().length, 1);
  assert.equal((db._tables.activityLog ?? []).filter((l) => l.action === "call_info").length, 1);
});

test("retirer le statut (—) : Info vide, Pipeline inchangé", async () => {
  reset({ salesStage: "DEMO_BOOKED", callInfo: "DEMO_BOOKED" });
  await set(null);
  assert.equal(p1().callInfo, null);
  assert.equal(p1().salesStage, "DEMO_BOOKED");
});

test("isolation : un prospect d'un autre compte n'est pas modifié", async () => {
  reset();
  assert.equal(await set("CLOSED", "ws", "pX"), null);
  assert.equal(db._tables.prospect[1].callInfo, null);
  assert.equal(await saveCallDetails({ workspaceId: "ws", prospectId: "pX", details: "x" }), null);
});

test("Détails : texte enregistré (2000 caractères max), vide = effacé ; valeurs d'Info validées", async () => {
  reset();
  assert.deepEqual(await saveCallDetails({ workspaceId: "ws", prospectId: "p1", details: "  Rappeler mardi, parle à Marie  " }), { callDetails: "Rappeler mardi, parle à Marie" });
  assert.equal(p1().callDetails, "Rappeler mardi, parle à Marie");
  await saveCallDetails({ workspaceId: "ws", prospectId: "p1", details: "x".repeat(3000) });
  assert.equal(String(p1().callDetails).length, 2000);
  await saveCallDetails({ workspaceId: "ws", prospectId: "p1", details: "   " });
  assert.equal(p1().callDetails, null);
  assert.equal(isCallInfo("CLOSED"), true);
  assert.equal(isCallInfo("WON"), false);
});

test("favori : l'étoile se remplit et se vide ; jamais sur un prospect d'un autre compte", async () => {
  reset();
  assert.deepEqual(await setCallFavorite({ workspaceId: "ws", prospectId: "p1", favorite: true }), { callFavorite: true });
  assert.equal(p1().callFavorite, true);
  await setCallFavorite({ workspaceId: "ws", prospectId: "p1", favorite: false });
  assert.equal(p1().callFavorite, false);
  assert.equal(await setCallFavorite({ workspaceId: "ws", prospectId: "pX", favorite: true }), null);
  assert.equal(db._tables.prospect[1].callFavorite, undefined);
});

test("fiche d'appel : infos, courriels (réponse incluse) et appels précédents ; rien pour un autre compte", async () => {
  reset({ phone: "514-555-0199" });
  db._tables.campaign = [{ id: "c1", workspaceId: "ws", name: "Lavage 3 ans et moins" }];
  db._tables.emailActivity = [
    { id: "e1", prospectId: "p1", campaignId: "c1", sentAt: new Date("2026-11-30T14:00:00Z"), emailSubject: "Lume", isFollowUp: false, followUpIndex: 0, openCount: 2, clickCount: 1, replySentiment: "positive", replySnippet: "Oui, appelez-moi" },
  ];
  db._tables.callLog = [{ id: "k1", prospectId: "p1", workspaceId: "ws", createdAt: new Date(), outcome: "NO_ANSWER", whoAnswered: null, notes: null }];
  const card = await callCard("ws", "p1");
  assert.equal(card?.prospect.companyName, "Lavage Pro");
  assert.equal(card?.emails.length, 1);
  assert.equal(card?.emails[0].replySnippet, "Oui, appelez-moi");
  assert.equal(card?.calls.length, 1);
  assert.equal(await callCard("ws", "pX"), null);
});

run("Page Appels : Info → Pipeline, Détails, favoris, fiche d'appel");
