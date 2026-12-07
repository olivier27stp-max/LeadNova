/**
 * Tableau de bord (Prisma simulé) : filtre de période en heure de Montréal, filtre de campagne, comptage sur des
 * événements datés (un prospect passé de Contacté à Répondu reste contacté), réponses humaines seulement
 * (absence du bureau exclue), rebond ≠ réponse, « — » au lieu d'une division par zéro, boîtes d'envoi,
 * rendez-vous bookés, prêts à envoyer.
 * Run with: npx tsx tests/dashboard-stats.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { getDashboardStats } from "../src/lib/dashboard-stats";
import {
  type DashboardFilters,
  formatRate,
  formatRatio,
  parseDashboardFilters,
  resolvePeriod,
} from "../src/lib/dashboard-filters";
import { quebecMidnight } from "../src/lib/quebec-time";
import { recordReplyClassification } from "../src/lib/reply-classifier";

delete process.env.ANTHROPIC_API_KEY;

const db = installFakePrisma();
const T = db._tables;

// Lundi 7 décembre 2026, midi à Montréal (heure normale, UTC−5) ; minuit à Montréal = 05:00 UTC
const NOW = new Date("2026-12-07T17:00:00Z");
const TODAY = new Date("2026-12-07T15:00:00Z"); // 10 h à Montréal
const LAST_NIGHT = new Date("2026-12-07T04:30:00Z"); // 6 déc. 23 h 30 à Montréal : PAS aujourd'hui
const TEN_DAYS_AGO = new Date("2026-11-27T15:00:00Z");
const OCTOBER = new Date("2026-10-01T15:00:00Z");

const f = (o: Partial<DashboardFilters> = {}): DashboardFilters => ({ period: "30", from: null, to: null, campaignIds: [], ...o });
const stats = (o: Partial<DashboardFilters> = {}) => getDashboardStats("ws", f(o), NOW);

let seq = 0;
function send(o: Record<string, unknown> = {}) {
  const row = {
    id: `a${++seq}`, prospectId: "p1", campaignId: "c1", emailAccountId: "acc1", sentAt: TODAY,
    emailSubject: "Bonjour", emailBody: "…",
    replyReceived: false, repliedAt: null, replySentiment: null,
    bounce: false, bouncedAt: null, unsubscribed: false, unsubscribedAt: null, unsubscribeSource: null,
    ...o,
  };
  T.emailActivity.push(row);
  return row;
}
function prospect(id: string, o: Record<string, unknown> = {}) {
  T.prospect.push({
    id, workspaceId: "ws", companyName: `Entreprise ${id}`, city: "Laval", status: "CONTACTED", leadScore: 50,
    archivedAt: null, email: `${id}@exemple.ca`, emailGuessed: false, emailStatus: "unknown", salesStage: null,
    dateDiscovered: OCTOBER, enrichedAt: null, ...o,
  });
}

function reset() {
  for (const k of Object.keys(T)) delete T[k];
  seq = 0;
  T.campaign = [
    { id: "c1", workspaceId: "ws", name: "Lavage", number: 1, createdAt: new Date("2026-11-01") },
    { id: "c2", workspaceId: "ws", name: "Toiture", number: 2, createdAt: new Date("2026-11-02") },
    { id: "cx", workspaceId: "autre", name: "Autre espace", number: 1, createdAt: new Date("2026-11-03") },
  ];
  T.emailAccount = [
    { id: "acc1", workspaceId: "ws", email: "olivier@essayerlume.com", sortOrder: 0 },
    { id: "acc2", workspaceId: "ws", email: "info@essayerlume.com", sortOrder: 1 },
  ];
  T.emailActivity = [];
  T.prospect = [];
  T.campaignContact = [];
  T.activityLog = [];
  T.blacklist = [];
  for (const id of ["p1", "p2", "p3", "p4", "p5"]) prospect(id);
}

// ── 1. Filtre de période ──
test("période : un envoi hors période n'est pas compté (Aujourd'hui, 7 jours, 30 jours, Tout, plage)", async () => {
  reset();
  send({ prospectId: "p1", sentAt: TODAY });
  send({ prospectId: "p2", sentAt: LAST_NIGHT });
  send({ prospectId: "p3", sentAt: TEN_DAYS_AGO });
  send({ prospectId: "p4", sentAt: OCTOBER });

  assert.equal((await stats({ period: "today" })).metrics.emailsSent, 1, "23 h 30 la veille (Montréal) n'est pas aujourd'hui");
  assert.equal((await stats({ period: "7" })).metrics.emailsSent, 2);
  assert.equal((await stats({ period: "30" })).metrics.emailsSent, 3);
  assert.equal((await stats({ period: "all" })).metrics.emailsSent, 4);
  const oct = await stats({ period: "custom", from: "2026-10-01", to: "2026-10-01" });
  assert.equal(oct.metrics.emailsSent, 1);
  assert.equal(oct.metrics.prospectsContacted, 1);
});

test("période : les réponses et rebonds comptent à LEUR date, pas à celle de l'envoi", async () => {
  reset();
  send({ prospectId: "p1", sentAt: OCTOBER, replyReceived: true, repliedAt: TODAY, replySentiment: "neutral" });
  send({ prospectId: "p2", sentAt: TODAY, replyReceived: true, repliedAt: OCTOBER, replySentiment: "neutral" });
  const s = await stats({ period: "today" });
  assert.equal(s.metrics.emailsSent, 1);
  assert.equal(s.metrics.replies, 1, "seule la réponse reçue aujourd'hui compte");
});

// ── 2. Filtre de campagne ──
test("campagne : une campagne exclue n'est pas comptée (ni un autre espace de travail)", async () => {
  reset();
  send({ prospectId: "p1", campaignId: "c1" });
  send({ prospectId: "p2", campaignId: "c2", replyReceived: true, repliedAt: TODAY, replySentiment: "positive" });
  send({ prospectId: "p3", campaignId: "cx" });
  send({ prospectId: "p4", campaignId: null }); // envoi manuel hors campagne

  const all = await stats();
  assert.equal(all.metrics.emailsSent, 2, "toutes les campagnes de l'espace, sans hors-campagne ni autre espace");
  assert.equal(all.metrics.replies, 1);

  const onlyC1 = await stats({ campaignIds: ["c1"] });
  assert.equal(onlyC1.metrics.emailsSent, 1);
  assert.equal(onlyC1.metrics.replies, 0, "la réponse de la campagne exclue ne compte pas");
  assert.equal(onlyC1.recentEmails.length, 1);
  assert.deepEqual(onlyC1.filters.campaignIds, ["c1"]);

  const both = await stats({ campaignIds: ["c1", "c2"] });
  assert.equal(both.metrics.emailsSent, 2);

  // Campagne d'un autre espace (lien partagé, campagne supprimée) : ignorée → toutes les campagnes
  const foreign = await stats({ campaignIds: ["cx"] });
  assert.equal(foreign.metrics.emailsSent, 2);
  assert.deepEqual(foreign.filters.campaignIds, []);
});

// ── 3. Comptage cumulatif ──
test("un prospect passé de Contacté à Répondu reste compté dans « Prospects contactés »", async () => {
  reset();
  T.prospect.find((p) => p.id === "p1")!.status = "REPLIED";
  T.prospect.find((p) => p.id === "p2")!.status = "NOT_INTERESTED";
  send({ prospectId: "p1", replyReceived: true, repliedAt: TODAY, replySentiment: "positive" });
  send({ prospectId: "p1", sentAt: TEN_DAYS_AGO }); // 2 courriels, un seul prospect
  send({ prospectId: "p2", replyReceived: true, repliedAt: TODAY, replySentiment: "negative" });
  send({ prospectId: "p3" });

  const m = (await stats()).metrics;
  assert.equal(m.emailsSent, 4);
  assert.equal(m.prospectsContacted, 3, "Répondu et Non intéressé restent contactés");
  assert.equal(m.replies, 2);
  assert.equal(m.replyRate, 2 / 3);
  assert.equal(m.positiveReplies, 1);
  assert.equal(m.positiveRate, 1 / 3);
  assert.equal(m.notInterested, 1);
});

// ── 4. Réponses automatiques ──
test("une réponse automatique d'absence n'est pas comptée comme une réponse", async () => {
  reset();
  send({ prospectId: "p1", replyReceived: true, repliedAt: TODAY, replySentiment: "out_of_office" });
  send({ prospectId: "p2" });
  // Depuis #63 : une absence remet replyReceived à false (les relances continuent)
  send({ prospectId: "p3", replyReceived: false, repliedAt: TODAY, replySentiment: "out_of_office" });
  const s = await stats();
  assert.equal(s.recentEmails.find((e) => e.id === "a3")?.autoReply, true);
  assert.equal(s.recentEmails.find((e) => e.id === "a3")?.replied, false);
  assert.equal(s.metrics.replies, 0);
  assert.equal(s.metrics.replyRate, 0);
  assert.equal(s.metrics.prospectsContacted, 3);
  assert.equal(s.recentEmails.find((e) => e.id === "a1")?.replied, false);
  assert.equal(s.recentEmails.find((e) => e.id === "a1")?.autoReply, true);
});

test("une absence arrivée APRÈS une vraie réponse ne l'efface pas", async () => {
  reset();
  const a = send({ prospectId: "p1", replyReceived: true, repliedAt: TEN_DAYS_AGO, replySentiment: "positive", replySnippet: "Appelez-moi" });
  const ooo = async () => ({ category: "out_of_office" as const, confidence: 0.9, reason: "Absent jusqu'au 4 janvier" });
  const r = await recordReplyClassification(a.id, "p1", "Je suis absent du bureau jusqu'au 4 janvier.", "ws", { receivedAt: TODAY }, ooo);
  assert.equal(r?.category, "out_of_office");
  assert.equal(a.replySentiment, "positive");
  assert.equal(a.repliedAt, TEN_DAYS_AGO);
  assert.equal((await stats()).metrics.replies, 1);
});

// ── 5. Rebonds ──
test("un rebond compte dans le taux de rebond et pas comme une réponse", async () => {
  reset();
  // Rebond reconnu par l'IMAP (jamais une réponse) et rebond classé par le classeur de réponses
  send({ prospectId: "p1", bounce: true, bouncedAt: TODAY });
  send({ prospectId: "p2", bounce: true, bouncedAt: TODAY, replyReceived: false, repliedAt: TODAY, replySentiment: "bounce" });
  send({ prospectId: "p3" });
  send({ prospectId: "p4" });
  const m = (await stats()).metrics;
  assert.equal(m.bounces, 2);
  assert.equal(m.bounceRate, 0.5);
  assert.equal(m.bounceAlert, true, "au-dessus de 3 % : carte en rouge");
  assert.equal(m.replies, 0);
  assert.equal(m.replyRate, 0);
});

test("taux de rebond de 3 % pile : pas d'alerte ; au-dessus : alerte", async () => {
  reset();
  for (let i = 0; i < 100; i++) send({ prospectId: `x${i}`, bounce: i < 3, bouncedAt: i < 3 ? TODAY : null });
  assert.equal((await stats()).metrics.bounceAlert, false);
  send({ prospectId: "x100", bounce: true, bouncedAt: TODAY });
  assert.equal((await stats()).metrics.bounceAlert, true);
});

// ── 6. Division par zéro ──
test("les taux affichent « — » plutôt qu'une division par zéro", async () => {
  reset();
  const m = (await stats()).metrics;
  assert.equal(m.emailsSent, 0);
  assert.equal(m.bounceRate, null);
  assert.equal(m.replyRate, null);
  assert.equal(m.positiveRate, null);
  assert.equal(m.emailsPerMeeting, null);
  assert.equal(formatRate(m.bounceRate), "—");
  assert.equal(formatRate(m.replyRate), "—");
  assert.equal(formatRatio(m.emailsPerMeeting), "—");
  assert.ok(formatRate(0.123).startsWith("12,3"));
  assert.equal(formatRate(0), "0 %");

  // Envois sans rendez-vous : courriels par rendez-vous = « — »
  send({ prospectId: "p1" });
  assert.equal(formatRatio((await stats()).metrics.emailsPerMeeting), "—");

  // Espace sans aucune campagne
  T.campaign = [];
  const none = await stats();
  assert.equal(none.metrics.emailsSent, 0);
  assert.equal(formatRate(none.metrics.bounceRate), "—");
});

// ── Boîtes d'envoi ──
test("statistiques par boîte d'envoi : envoyés, rebonds (taux, alerte > 3 %), réponses, positives", async () => {
  reset();
  send({ prospectId: "p1", emailAccountId: "acc1", bounce: true, bouncedAt: TODAY });
  send({ prospectId: "p2", emailAccountId: "acc1", replyReceived: true, repliedAt: TODAY, replySentiment: "positive" });
  for (let i = 0; i < 40; i++) send({ prospectId: `y${i}`, emailAccountId: "acc2", bounce: i === 0, bouncedAt: i === 0 ? TODAY : null });
  send({ prospectId: "p3", emailAccountId: "acc2", replyReceived: true, repliedAt: TODAY, replySentiment: "out_of_office" });
  send({ prospectId: "p4", emailAccountId: "supprimee" });
  send({ prospectId: "p5", emailAccountId: "acc1", campaignId: "c2" });

  const rows = (await stats({ campaignIds: ["c1"] })).mailboxes;
  const acc1 = rows.find((r) => r.id === "acc1")!;
  const acc2 = rows.find((r) => r.id === "acc2")!;
  const unknown = rows.find((r) => r.id === null)!;
  assert.deepEqual(
    { sent: acc1.sent, bounces: acc1.bounces, rate: acc1.bounceRate, alert: acc1.bounceAlert, replies: acc1.replies, positive: acc1.positive },
    { sent: 2, bounces: 1, rate: 0.5, alert: true, replies: 1, positive: 1 },
    "la campagne c2 est exclue par le filtre"
  );
  assert.deepEqual(
    { sent: acc2.sent, bounces: acc2.bounces, alert: acc2.bounceAlert, replies: acc2.replies },
    { sent: 41, bounces: 1, alert: false, replies: 0 },
    "1/41 = 2,4 % : pas d'alerte ; l'absence n'est pas une réponse"
  );
  assert.equal(unknown.sent, 1);
  assert.equal(rows[0].id, "acc2", "triées par nombre d'envois");
});

// ── Rendez-vous ──
test("rendez-vous bookés : Setting call prévu ou plus loin, dans la période, filtrés par campagne", async () => {
  reset();
  const stage = (prospectId: string, to: string, createdAt: Date) =>
    T.activityLog.push({ id: `l${++seq}`, workspaceId: "ws", action: "sales_stage", relatedEntityId: prospectId, title: "", metadata: { to }, createdAt });
  stage("p1", "SETTING_BOOKED", TODAY);
  stage("p1", "SETTING_DONE", TODAY); // même prospect : compté une fois
  stage("p2", "POSITIVE_REPLY", TODAY); // pas encore un rendez-vous
  stage("p3", "DEMO_DONE", TEN_DAYS_AGO);
  stage("p4", "SETTING_BOOKED", OCTOBER); // hors des 30 jours
  T.prospect.find((p) => p.id === "p5")!.salesStage = "TRIAL"; // posé avant l'historique daté
  T.campaignContact.push({ id: "cc1", campaignId: "c1", prospectId: "p1" });
  for (let i = 0; i < 9; i++) send({ prospectId: "p1", campaignId: "c1" });
  send({ prospectId: "p3", campaignId: "c2" });

  const m = (await stats()).metrics;
  assert.equal(m.meetingsBooked, 2, "p1 et p3");
  assert.equal(m.emailsPerMeeting, 5, "10 courriels ÷ 2 rendez-vous");
  assert.equal(formatRatio(m.emailsPerMeeting), "5");
  assert.equal((await stats({ period: "all" })).metrics.meetingsBooked, 4, "Tout : + p4 et l'étape posée avant l'historique");
  const c1 = (await stats({ campaignIds: ["c1"] })).metrics;
  assert.equal(c1.meetingsBooked, 1, "seulement les prospects de la campagne");
  assert.equal(c1.emailsPerMeeting, 9);
});

// ── Prospection ──
test("prêts à envoyer : courriel trouvé et valide, jamais contacté, pas sur la liste noire", async () => {
  reset();
  T.prospect = [];
  prospect("ok1", { emailStatus: "valid" });
  prospect("ok2", { emailStatus: "valid", email: "Marc@Toiture.ca" });
  prospect("devine", { emailStatus: "valid", emailGuessed: true });
  prospect("risque", { emailStatus: "risky" });
  prospect("contacte", { emailStatus: "valid" });
  prospect("noire", { emailStatus: "valid", email: "stop@exemple.ca" });
  prospect("domaine", { emailStatus: "valid", email: "a@bloque.ca" });
  prospect("archive", { emailStatus: "valid", archivedAt: OCTOBER });
  prospect("sans", { emailStatus: "valid", email: null });
  send({ prospectId: "contacte" });
  T.blacklist.push({ id: "b1", workspaceId: "ws", email: "stop@exemple.ca", domain: null });
  T.blacklist.push({ id: "b2", workspaceId: "ws", email: null, domain: "bloque.ca" });
  T.campaignContact.push({ id: "cc1", campaignId: "c2", prospectId: "ok2" });

  assert.equal((await stats()).metrics.readyToSend, 2);
  assert.equal((await stats({ period: "today" })).metrics.readyToSend, 2, "nombre actuel : la période ne change rien");
  assert.equal((await stats({ campaignIds: ["c2"] })).metrics.readyToSend, 1, "seulement les inscrits de la campagne");
});

test("nouveaux et enrichis : datés par la découverte et l'enrichissement ; listes récentes filtrées", async () => {
  reset();
  T.prospect = [];
  prospect("n1", { dateDiscovered: TODAY, enrichedAt: TODAY });
  prospect("n2", { dateDiscovered: TEN_DAYS_AGO, enrichedAt: null });
  prospect("old", { dateDiscovered: OCTOBER, enrichedAt: TODAY });
  T.campaignContact.push({ id: "cc1", campaignId: "c1", prospectId: "n2" });

  const s = await stats();
  assert.equal(s.metrics.newProspects, 2);
  assert.equal(s.metrics.enrichedProspects, 2, "enrichi aujourd'hui même si découvert en octobre");
  assert.deepEqual(s.recentProspects.map((p) => p.id), ["n1", "n2"]);
  const today = await stats({ period: "today" });
  assert.equal(today.metrics.newProspects, 1);
  const c1 = await stats({ campaignIds: ["c1"] });
  assert.equal(c1.metrics.newProspects, 1);
  assert.equal(c1.metrics.enrichedProspects, 0);
  assert.deepEqual(c1.recentProspects.map((p) => p.id), ["n2"]);
});

test("non intéressés : réponses négatives ou « non merci » ; désabonnements par lien à part", async () => {
  reset();
  send({ prospectId: "p1", replyReceived: true, repliedAt: TODAY, replySentiment: "negative" });
  send({ prospectId: "p2", replyReceived: true, repliedAt: TODAY, replySentiment: "unsubscribe", unsubscribed: true, unsubscribedAt: TODAY, unsubscribeSource: "reply" });
  send({ prospectId: "p3", unsubscribed: true, unsubscribedAt: TODAY, unsubscribeSource: "link" });
  send({ prospectId: "p4", unsubscribed: true, unsubscribedAt: OCTOBER, unsubscribeSource: "link" });
  const m = (await stats()).metrics;
  assert.equal(m.notInterested, 2);
  assert.equal(m.linkUnsubscribes, 1, "le désabonnement d'octobre est hors période");
  assert.equal(m.replies, 2, "« non merci » est une réponse humaine");
});

// ── Heure de Montréal ──
test("minuit à Montréal : heure normale, heure d'été et changements d'heure", () => {
  assert.equal(quebecMidnight("2026-12-07").toISOString(), "2026-12-07T05:00:00.000Z");
  assert.equal(quebecMidnight("2026-07-01").toISOString(), "2026-07-01T04:00:00.000Z");
  assert.equal(quebecMidnight("2026-03-08").toISOString(), "2026-03-08T05:00:00.000Z", "passage à l'heure d'été à 2 h");
  assert.equal(quebecMidnight("2026-03-09").toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(quebecMidnight("2026-11-01").toISOString(), "2026-11-01T04:00:00.000Z", "retour à l'heure normale à 2 h");
  assert.equal(quebecMidnight("2026-11-02").toISOString(), "2026-11-02T05:00:00.000Z");

  const r = resolvePeriod({ period: "custom", from: "2026-03-08", to: "2026-03-08" });
  assert.equal(r.since?.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(r.until?.toISOString(), "2026-03-09T04:00:00.000Z", "journée de 23 h");
  assert.equal(resolvePeriod({ period: "7", from: null, to: null }, NOW).since?.toISOString(), "2026-12-01T05:00:00.000Z");
  // 1 h du matin le 7 décembre à Montréal = encore le 7 ; 23 h 59 le 6 = encore le 6
  assert.equal(resolvePeriod({ period: "today", from: null, to: null }, new Date("2026-12-07T06:00:00Z")).since?.toISOString(), "2026-12-07T05:00:00.000Z");
  assert.equal(resolvePeriod({ period: "today", from: null, to: null }, new Date("2026-12-07T04:59:00Z")).since?.toISOString(), "2026-12-06T05:00:00.000Z");
});

test("filtres de l'URL : défaut 30 jours, valeurs invalides ignorées, plage inversée remise dans l'ordre", () => {
  const p = (q: string) => parseDashboardFilters(new URLSearchParams(q), NOW);
  assert.deepEqual(p(""), { period: "30", from: null, to: null, campaignIds: [] });
  assert.equal(p("period=n'importe").period, "30");
  assert.equal(p("period=custom").period, "30", "plage sans date de début");
  assert.deepEqual(p("period=custom&from=2026-11-30&to=2026-11-01"), { period: "custom", from: "2026-11-01", to: "2026-11-30", campaignIds: [] });
  assert.equal(p("period=custom&from=2026-11-01").to, "2026-12-07", "fin par défaut : aujourd'hui");
  assert.deepEqual(p("campaigns=c1,c2,c1").campaignIds, ["c1", "c2"]);
});

run("Tableau de bord");
