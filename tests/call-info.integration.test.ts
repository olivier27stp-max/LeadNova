/**
 * Page Appels : colonne « Info » → Pipeline, et colonne « Détails » (Prisma simulé).
 * Booked demo = « Closing call prévu », Closed = « Payant », Not interested = « Perdu », Follow up = rien.
 * Run with: npx tsx tests/call-info.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { applyCallInfo, callbackAfterCall, callCard, followUpDate, isCallInfo, saveCallDetails, setCallFavorite, setFollowUp } from "../src/lib/call-info";
import { daysUntil, followUpBadge } from "../src/lib/call-options";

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

test("fiche d'appel complète (comme la page Prospects) : chance de conversion, engagement, nombre d'appels, campagnes", async () => {
  reset({ phone: "514-555-0199", email: "jean@lavagepro.ca", emailOpenCount: 3, ownerName: "Jean Roy", ownerEvidence: "Jean Roy, propriétaire", leadScore: 55 });
  db._tables.campaign = [{ id: "c1", workspaceId: "ws", name: "Lavage 3 ans et moins", number: 4 }];
  db._tables.campaign.push({ id: "c2", workspaceId: "ws", name: "Autre", number: 5 });
  db._tables.campaignContact = [{ id: "cc1", campaignId: "c1", prospectId: "p1" }, { id: "cc2", campaignId: "c2", prospectId: "pX" }];
  db._tables.callLog = Array.from({ length: 23 }, (_, i) => ({ id: `k${i}`, prospectId: "p1", workspaceId: "ws", createdAt: new Date(Date.now() - i * 1000), outcome: "NO_ANSWER" }));
  const card = await callCard("ws", "p1");
  assert.ok(card);
  assert.equal(typeof card.prospect.conversion.score, "number");
  assert.equal(typeof card.prospect.engagement.score, "number");
  assert.equal(card.prospect.ownerEvidence, "Jean Roy, propriétaire");
  assert.equal(card.prospect.leadScore, 55);
  assert.equal(card.calls.length, 20, "liste limitée à 20");
  assert.equal(card.callCount, 23, "mais le nombre d'appels est exact");
  assert.deepEqual(card.campaigns.map((c) => c.number), [4]);
});

test("relance du Follow up : date du Québec + N jours, vers 9 h (14 h UTC), même tard le soir", () => {
  // 1er déc. 03 h UTC = 30 nov. 22 h à Montréal : « dans 3 jours » = 3 déc.
  assert.equal(followUpDate(3, new Date("2026-12-01T03:00:00Z")).toISOString(), "2026-12-03T14:00:00.000Z");
  assert.equal(followUpDate(0, new Date("2026-12-01T15:00:00Z")).toISOString(), "2026-12-01T14:00:00.000Z");
  assert.equal(followUpDate(30, new Date("2026-12-15T15:00:00Z")).toISOString(), "2027-01-14T14:00:00.000Z");
});

test("jours restants : recalculés chaque jour (dates du calendrier), aujourd'hui, en retard", () => {
  const at = new Date(2026, 11, 4, 10).toISOString();
  assert.equal(daysUntil(at, new Date(2026, 11, 1, 23, 59)), 3);
  assert.equal(daysUntil(at, new Date(2026, 11, 2, 0, 1)), 2, "le lendemain : un jour de moins");
  assert.equal(daysUntil(at, new Date(2026, 11, 4, 23, 0)), 0);
  assert.equal(daysUntil(at, new Date(2026, 11, 6, 8, 0)), -2);
  assert.deepEqual(followUpBadge(3), { label: "Relance dans 3 j", tone: "future" });
  assert.deepEqual(followUpBadge(1), { label: "Relance demain", tone: "future" });
  assert.deepEqual(followUpBadge(0), { label: "Relance aujourd'hui", tone: "today" });
  assert.deepEqual(followUpBadge(-2), { label: "Relance en retard de 2 j", tone: "late" });
});

test("relance : posée, changée, retirée ; journalisée ; jamais sur un prospect d'un autre compte", async () => {
  reset({ callInfo: "FOLLOW_UP" });
  const r = await setFollowUp({ workspaceId: "ws", prospectId: "p1", days: 7, userId: "u1" });
  assert.ok(r?.callbackAt);
  assert.equal((p1().callbackAt as Date).toISOString(), r.callbackAt);
  assert.equal(daysUntil(r.callbackAt!, new Date()) >= 6, true);
  const logs = (db._tables.activityLog ?? []).filter((l) => l.action === "call_follow_up");
  assert.equal(logs.length, 1);
  assert.match(String(logs[0].title), /relance dans 7 jours/);
  assert.deepEqual(await setFollowUp({ workspaceId: "ws", prospectId: "p1", days: null }), { callbackAt: null });
  assert.equal(p1().callbackAt, null);
  assert.equal(await setFollowUp({ workspaceId: "ws", prospectId: "pX", days: 3 }), null);
  assert.equal(db._tables.prospect[1].callbackAt, undefined);
});

test("statut qui quitte « Follow up » : la relance est retirée ; sinon elle reste", async () => {
  const when = new Date("2026-12-08T14:00:00Z");
  reset({ callInfo: "FOLLOW_UP", callbackAt: when });
  const out = await set("DEMO_BOOKED");
  assert.equal(out?.callbackAt, null);
  assert.equal(p1().callbackAt, null);

  reset({ callInfo: "FOLLOW_UP", callbackAt: when });
  await set(null);
  assert.equal(p1().callbackAt, null, "statut retiré : relance retirée");

  reset({ callInfo: "FOLLOW_UP", callbackAt: when });
  const same = await set("FOLLOW_UP");
  assert.equal(p1().callbackAt, when, "toujours Follow up : relance gardée");
  assert.equal("callbackAt" in (same ?? {}), false);

  reset({ callInfo: "DEMO_BOOKED", callbackAt: when });
  await set("NOT_INTERESTED");
  assert.equal(p1().callbackAt, when, "rappel posé ailleurs (journal) : pas touché");
});

test("rappel après un appel : boutons rapides sans effet ; journal remplace ou retire ; relance d'un Follow up protégée", () => {
  const d = new Date("2026-12-10T14:00:00Z");
  assert.deepEqual(callbackAfterCall({ sent: false, callbackAt: null, callInfo: "FOLLOW_UP" }), {}, "« Aucune réponse » / « Une réponse »");
  assert.deepEqual(callbackAfterCall({ sent: false, callbackAt: null, callInfo: null }), {});
  assert.deepEqual(callbackAfterCall({ sent: true, callbackAt: d, callInfo: null }), { callbackAt: d });
  assert.deepEqual(callbackAfterCall({ sent: true, callbackAt: d, callInfo: "FOLLOW_UP" }), { callbackAt: d }, "nouvelle date : remplace");
  assert.deepEqual(callbackAfterCall({ sent: true, callbackAt: null, callInfo: null }), { callbackAt: null }, "rappel fait : retiré");
  assert.deepEqual(callbackAfterCall({ sent: true, callbackAt: null, callInfo: "FOLLOW_UP" }), {}, "relance du Follow up gardée");
});

run("Page Appels : Info → Pipeline, Détails, favoris, fiche d'appel");
