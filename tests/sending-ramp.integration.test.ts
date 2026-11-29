/**
 * Montée progressive du volume d'envoi (Prisma et Slack simulés) : paliers 5 → 10 → 15 → 20 par boîte,
 * dates du Québec, garde-fous (rebonds, plaintes, désabonnements par lien seulement), redescente + alerte Slack,
 * pause, pause des Fêtes, montée manuelle, maximum par jour des campagnes, plafond DAILY_EMAIL_LIMIT.
 * Run with: npx tsx tests/sending-ramp.integration.test.ts
 */
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import {
  addDays,
  formatDayMonth,
  guardrailReason,
  isHolidayDate,
  nextTierDate,
  tierLimit,
} from "../src/lib/sending-ramp";
import {
  advanceRamps,
  boxStats,
  campaignDailyMax,
  resetRampTickCache,
  startRampIfNeeded,
  workspaceSendingCapacity,
} from "../src/lib/sending-ramp-server";
import { effectiveProspectLimit } from "../src/lib/prospect-limit";
import { getNextSendingAccount, recordAccountSend } from "../src/lib/email-account-rotation";
import { sendEmail, canSendEmail, HOLIDAY_PAUSE_ACTIVE, CAMPAIGN_DAILY_MAX_REACHED } from "../src/lib/email-sender";
import { processSlackQueue } from "../src/lib/slack-notifications";
import { dailyEmailCeiling } from "../src/lib/config";
import { quebecDateString } from "../src/lib/quebec-time";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "f".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
const db = installFakePrisma();
const WEBHOOK = "https://hooks.slack.com/services/TR/BR/secretR0000";

const sent: Array<Record<string, unknown>> = [];
(nodemailer as unknown as { createTransport: unknown }).createTransport = () => ({
  sendMail: async (o: Record<string, unknown>) => { sent.push(o); return {}; },
});

/** Midi au Québec, le jour donné */
const qc = (ymd: string) => new Date(`${ymd}T17:00:00Z`);
const ADDRESS = { address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" };

function box(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, workspaceId: "ws", email: `${id}@essayerlume.com`, displayName: "Olivier | Lume", domain: "essayerlume.com",
    smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: `${id}@essayerlume.com`, smtpPass: encrypt("app"),
    status: "WARMING", dailyLimit: 5, sentToday: 0, sentTodayDate: quebecDateString(), totalSent: 0, lastUsedAt: null,
    warmupStartedAt: null, warmupDayNumber: 0, bounceCount: 0, sortOrder: 0,
    rampEnabled: true, rampLevel: 1, rampDaysAtLevel: 0, rampLastTickDate: null, rampStartedAt: null,
    rampBlockedReason: null, rampLastDemotedAt: null,
    ...extra,
  };
}

function seed(boxes: Record<string, unknown>[], automation: Record<string, unknown> = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  sent.length = 0;
  resetRampTickCache();
  db._tables.emailAccount = boxes;
  db._tables.appSettings = [{
    id: "s", workspaceId: "ws",
    data: { company: { name: "Lume", ...ADDRESS }, email: { provider: "smtp" }, automation, slack: { enabled: true, webhookUrl: encrypt(WEBHOOK), threshold: 0.7 } },
  }];
  db._tables.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "ENRICHED", emailStatus: "valid" }];
  db._tables.campaign = [{ id: "c1", workspaceId: "ws", name: "Gestionnaires", maxPerDay: 30, maxPerDayOverride: null }];
  db._tables.campaignContact = [{ id: "cc1", campaignId: "c1", prospectId: "p1", createdAt: new Date() }];
  db._tables.emailActivity = [];
  db._tables.inboundMessage = [];
}

const row = (id: string) => db._tables.emailAccount.find((a) => a.id === id)! as Record<string, unknown> & { rampLevel: number };
const limitOf = (id: string) => effectiveProspectLimit(row(id) as never);

/** Un passage quotidien par jour, de `from` à `to` inclusivement ; renvoie la limite de la boîte chaque jour */
async function runDays(id: string, from: string, to: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    await advanceRamps({ now: qc(d) });
    out[d] = limitOf(id);
  }
  return out;
}

/** Envois de campagne de la boîte (7 derniers jours par rapport à `at`) */
function sends(accountId: string, at: string, n: number, flags: (i: number) => Record<string, unknown> = () => ({})) {
  for (let i = 0; i < n; i++) {
    db._tables.emailActivity.push({
      id: `${accountId}-${at}-${i}`, prospectId: "p1", campaignId: "c1", emailAccountId: accountId,
      sentAt: new Date(qc(at).getTime() - 3600_000), bounce: false, unsubscribed: false, unsubscribeSource: null, ...flags(i),
    });
  }
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = log; }
};

// ─── Paliers et dates ───

test("paliers : 5 / 10 / 15 / 20 (plafond)", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 0].map(tierLimit), [5, 10, 15, 20, 20, 5]);
});

test("premier envoi lundi 30/11 : 5 / jour jusqu'au 06/12, 10 dès le 07/12, 15 dès le 14/12, 20 dès le 21/12", async () => {
  seed([box("a")]);
  await startRampIfNeeded("a", qc("2026-11-30"));
  assert.equal(nextTierDate(row("a") as never, "2026-11-30"), "2026-12-07");
  assert.equal(formatDayMonth("2026-12-07"), "07/12");
  const days = await runDays("a", "2026-11-30", "2026-12-21");
  for (const [d, lim] of Object.entries(days)) {
    const expected = d < "2026-12-07" ? 5 : d < "2026-12-14" ? 10 : d < "2026-12-21" ? 15 : 20;
    assert.equal(lim, expected, `${d}`);
  }
  assert.equal(row("a").rampLevel, 4);
  assert.equal(nextTierDate(row("a") as never, "2026-12-21"), null, "plafond atteint");
  // Plafond : reste à 20 après les Fêtes
  await runDays("a", "2026-12-22", "2027-01-31");
  assert.equal(limitOf("a"), 20);
});

test("passage idempotent : plusieurs passages le même jour ne comptent qu'un jour", async () => {
  seed([box("a")]);
  await startRampIfNeeded("a", qc("2026-11-30"));
  for (let i = 0; i < 10; i++) await advanceRamps({ now: qc("2026-12-01") });
  assert.equal(row("a").rampDaysAtLevel, 2);
});

test("serveur arrêté 3 jours : les jours manqués sont rattrapés", async () => {
  seed([box("a")]);
  await startRampIfNeeded("a", qc("2026-11-30"));
  await advanceRamps({ now: qc("2026-12-03") });
  assert.equal(row("a").rampDaysAtLevel, 4);
});

test("avant le premier envoi de campagne : palier 1, rien ne progresse", async () => {
  seed([box("a")]);
  await runDays("a", "2026-11-30", "2026-12-20");
  assert.equal(row("a").rampLevel, 1);
  assert.equal(row("a").rampStartedAt, null);
  assert.equal(nextTierDate(row("a") as never, "2026-12-20"), null);
});

test("premier envoi (recordAccountSend) : la montée commence aujourd'hui, une seule fois", async () => {
  seed([box("a")]);
  await recordAccountSend("a");
  const started = row("a").rampStartedAt as Date;
  assert.ok(started instanceof Date);
  assert.equal(row("a").rampDaysAtLevel, 1);
  assert.equal(row("a").rampLastTickDate, quebecDateString());
  await recordAccountSend("a");
  assert.equal(row("a").rampStartedAt, started, "pas remise à zéro");
});

// ─── Garde-fous ───

test("garde-fous : rebonds > 5 % dès 20 envois, 1 plainte, désabonnements par lien > 2 % ET ≥ 2", () => {
  const s = (o: Partial<{ sent: number; bounces: number; linkUnsubscribes: number; complaints: number }>) =>
    guardrailReason({ sent: 0, bounces: 0, linkUnsubscribes: 0, complaints: 0, ...o });
  assert.equal(s({ sent: 19, bounces: 5 }), null, "moins de 20 envois : pas de garde-fou de rebonds");
  assert.match(String(s({ sent: 20, bounces: 2 })), /taux de rebond 10,0 %/);
  assert.equal(s({ sent: 100, bounces: 5 }), null, "5 % pile : sain");
  assert.match(String(s({ sent: 3, complaints: 1 })), /plainte pour pourriel/);
  assert.match(String(s({ sent: 50, linkUnsubscribes: 2 })), /désabonnements 4,0 %/);
  assert.equal(s({ sent: 10, linkUnsubscribes: 1 }), null, "1 seul désabonnement");
  assert.equal(s({ sent: 200, linkUnsubscribes: 2 }), null, "1 % : sain");
});

test("réponses « non merci » : ne comptent pas dans le garde-fou (liste noire seulement)", async () => {
  seed([box("a", { rampStartedAt: qc("2026-11-30"), rampDaysAtLevel: 7, rampLastTickDate: "2026-12-06" })]);
  sends("a", "2026-12-07", 50, (i) => (i < 6 ? { unsubscribed: true, unsubscribeSource: "reply" } : {}));
  assert.deepEqual(await boxStats("a", qc("2026-12-07")), { sent: 50, bounces: 0, linkUnsubscribes: 0, complaints: 0 });
  await advanceRamps({ now: qc("2026-12-07") });
  assert.equal(row("a").rampLevel, 2, "monte normalement");
  assert.equal(row("a").rampBlockedReason, null);
});

test("rebonds 10 % : pas de montée, redescend d'un palier (au plus une fois par 7 jours), alerte Slack (#leads-bby)", async () => {
  seed([box("a", { status: "ACTIVE", rampStartedAt: qc("2026-11-01"), rampLevel: 3, rampDaysAtLevel: 7, rampLastTickDate: "2026-12-06" })]);
  sends("a", "2026-12-07", 20, (i) => (i < 2 ? { bounce: true } : {}));
  await advanceRamps({ now: qc("2026-12-07") });
  assert.equal(row("a").rampLevel, 2, "15 → 10");
  assert.equal(limitOf("a"), 10);
  assert.match(String(row("a").rampBlockedReason), /taux de rebond/);
  assert.equal(db._tables.slackNotification.length, 1);

  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body) });
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  const out = await processSlackQueue({ fetchImpl, sleep: async () => {} });
  assert.deepEqual(out, { sent: 1, failed: 0, skipped: 0 });
  assert.equal(calls[0].url, WEBHOOK);
  for (const s of ["Garde-fou", "a@essayerlume.com", "taux de rebond 10,0 %", "15", "10", "/settings?section=emailAccounts"]) {
    assert.ok(calls[0].body.includes(s), `manque : ${s}`);
  }

  // Le lendemain, toujours mauvais : pas de nouvelle redescente ni de nouvelle alerte
  await advanceRamps({ now: qc("2026-12-08") });
  assert.equal(row("a").rampLevel, 2);
  assert.equal(db._tables.slackNotification.length, 1);

  // 7 jours après la redescente, toujours mauvais : redescend encore (10 → 5)
  sends("a", "2026-12-14", 20, (i) => (i < 3 ? { bounce: true } : {}));
  await advanceRamps({ now: qc("2026-12-14") });
  assert.equal(row("a").rampLevel, 1);
  assert.equal(db._tables.slackNotification.length, 2);

  // Au palier 1 : ne descend plus, reste bloqué
  await advanceRamps({ now: qc("2026-12-15") });
  assert.equal(row("a").rampLevel, 1);
  assert.equal(limitOf("a"), 5);

  // Propre ensuite : 7 jours sans incident, puis remonte
  db._tables.emailActivity = [];
  const days = await runDays("a", "2026-12-16", "2026-12-21");
  assert.equal(row("a").rampBlockedReason, null);
  assert.equal(Object.values(days).every((v) => v === 5), true);
  await advanceRamps({ now: qc("2026-12-22") }); // Fêtes : gelé
  assert.equal(row("a").rampLevel, 1);
});

test("1 plainte pour pourriel : bloque la montée (palier 1, pas de redescente possible)", async () => {
  seed([box("a", { rampStartedAt: qc("2026-11-30"), rampDaysAtLevel: 7, rampLastTickDate: "2026-12-06" })]);
  sends("a", "2026-12-07", 5);
  db._tables.inboundMessage.push({ id: "im1", workspaceId: "ws", messageId: "<arf@x>", emailAccountId: "a", kind: "complaint", createdAt: qc("2026-12-06") });
  await advanceRamps({ now: qc("2026-12-07") });
  assert.equal(row("a").rampLevel, 1, "ne monte pas");
  assert.match(String(row("a").rampBlockedReason), /plainte/);
  assert.equal(db._tables.slackNotification.length, 1);
});

test("désabonnements par lien 2/50 : redescend d'un palier", async () => {
  seed([box("a", { rampStartedAt: qc("2026-11-01"), rampLevel: 2, rampDaysAtLevel: 3, rampLastTickDate: "2026-12-06" })]);
  sends("a", "2026-12-07", 50, (i) => (i < 2 ? { unsubscribed: true, unsubscribeSource: "link" } : {}));
  await advanceRamps({ now: qc("2026-12-07") });
  assert.equal(row("a").rampLevel, 1);
  assert.match(String(row("a").rampBlockedReason), /désabonnements/);
});

// ─── Pause, Fêtes, montée manuelle ───

test("boîte en pause : 0 / jour, ne progresse pas, reprend à son palier", async () => {
  seed([box("a")]);
  await startRampIfNeeded("a", qc("2026-11-30"));
  await runDays("a", "2026-12-01", "2026-12-03"); // jour 4
  row("a").status = "PAUSED";
  const paused = await runDays("a", "2026-12-04", "2026-12-10");
  assert.equal(Object.values(paused).every((v) => v === 0), true);
  assert.equal(row("a").rampDaysAtLevel, 4);
  assert.equal(nextTierDate(row("a") as never, "2026-12-10"), null);
  row("a").status = "WARMING";
  await advanceRamps({ now: qc("2026-12-11") }); // jour 5
  assert.equal(limitOf("a"), 5);
  assert.equal(nextTierDate(row("a") as never, "2026-12-11"), "2026-12-14");
  await runDays("a", "2026-12-12", "2026-12-14");
  assert.equal(limitOf("a"), 10, "palier 2 le 14/12 (3 jours plus tard que sans la pause)");
});

test("pause des Fêtes (22/12 → 04/01) : les jours ne comptent pas, la montée reprend ensuite", async () => {
  assert.equal(isHolidayDate(null, "2026-12-21"), false);
  assert.equal(isHolidayDate(null, "2026-12-22"), true);
  assert.equal(isHolidayDate(null, "2027-01-01"), true);
  assert.equal(isHolidayDate(null, "2027-01-04"), true);
  assert.equal(isHolidayDate(null, "2027-01-05"), false);
  assert.equal(isHolidayDate({ enabled: false }, "2026-12-25"), false);
  seed([box("a")]);
  await startRampIfNeeded("a", qc("2026-12-18")); // jours 1-4 : 18, 19, 20, 21
  assert.equal(nextTierDate(row("a") as never, "2026-12-18"), "2027-01-08");
  await runDays("a", "2026-12-19", "2027-01-07");
  assert.equal(limitOf("a"), 5);
  assert.equal(row("a").rampDaysAtLevel, 7);
  await advanceRamps({ now: qc("2027-01-08") });
  assert.equal(limitOf("a"), 10);
});

test("pause des Fêtes active aujourd'hui : envois de campagne reportés, rien ne part", async () => {
  const [, mm, dd] = quebecDateString().split("-");
  seed([box("a")], { holidayPause: { enabled: true, from: `${dd}/${mm}`, to: `${dd}/${mm}` } });
  const can = await canSendEmail("ws");
  assert.equal(can.allowed, false);
  assert.equal(can.reason, HOLIDAY_PAUSE_ACTIVE);
  const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(r.deferred, true);
  assert.equal(r.error, HOLIDAY_PAUSE_ACTIVE);
  assert.equal(sent.length, 0);
  // Désactivée : ça repart
  seed([box("a")], { holidayPause: { enabled: false } });
  assert.equal((await sendEmail("p1", "Lume", "Bonjour", "c1")).success, true);
});

test("montée manuelle : limite fixe, aucun palier ne change", async () => {
  seed([box("a", { rampEnabled: false, dailyLimit: 12, rampStartedAt: qc("2026-11-01"), rampDaysAtLevel: 7, rampLastTickDate: "2026-12-06" })]);
  await runDays("a", "2026-12-07", "2026-12-20");
  assert.equal(row("a").rampLevel, 1);
  assert.equal(limitOf("a"), 12);
  assert.equal(nextTierDate(row("a") as never, "2026-12-20"), null);
  db._tables.emailAccount[0].sentTodayDate = quebecDateString();
  for (let i = 0; i < 12; i++) {
    assert.equal((await getNextSendingAccount("ws"))?.id, "a");
    await recordAccountSend("a");
  }
  assert.equal(await getNextSendingAccount("ws"), null);
});

// ─── Maximum par jour des campagnes et limite globale ───

test("max par jour de la campagne : auto = somme des paliers des boîtes qui ne sont pas en pause ; valeur manuelle plus basse", async () => {
  seed([box("a"), box("b", { rampLevel: 2 }), box("off", { status: "PAUSED", rampLevel: 4 })]);
  assert.equal(await workspaceSendingCapacity("ws"), 15);
  assert.deepEqual(await campaignDailyMax("c1", "ws"), { max: 15, auto: 15, override: null }, "ancien 30 ignoré");
  db._tables.campaign[0].maxPerDayOverride = 8;
  assert.deepEqual(await campaignDailyMax("c1", "ws"), { max: 8, auto: 15, override: 8 });
  db._tables.campaign[0].maxPerDayOverride = 50;
  assert.equal((await campaignDailyMax("c1", "ws")).max, 15, "jamais plus que les boîtes");
});

test("campagne à son max du jour : reportée sans envoi", async () => {
  seed([box("a"), box("b")]);
  db._tables.campaign[0].maxPerDayOverride = 2;
  assert.equal((await sendEmail("p1", "Lume", "Bonjour", "c1")).success, true);
  assert.equal((await sendEmail("p1", "Lume", "Bonjour", "c1")).success, true);
  const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(r.deferred, true);
  assert.equal(r.error, CAMPAIGN_DAILY_MAX_REACHED);
  assert.equal(sent.length, 2);
});

test("limite globale = somme des paliers ; DAILY_EMAIL_LIMIT ≤ 100 ignoré", async () => {
  assert.equal(dailyEmailCeiling(undefined), null);
  assert.equal(dailyEmailCeiling("50"), null);
  assert.equal(dailyEmailCeiling("100"), null);
  assert.equal(dailyEmailCeiling("150"), 150);
  seed([box("a"), box("b")]);
  for (let i = 0; i < 10; i++) {
    db._tables.emailActivity.push({ id: `x${i}`, prospectId: "p1", campaignId: "c1", emailAccountId: "a", sentAt: new Date(), bounce: false });
  }
  const can = await quiet(() => canSendEmail("ws"));
  assert.equal(can.allowed, false, "10 envois = 5 + 5");
});

run("Montée progressive : paliers, garde-fous, pause, Fêtes, maximum des campagnes");
