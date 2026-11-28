/**
 * Préchauffage externe : plafond de prospection des boîtes en préchauffage, aucun passage automatique
 * en « ACTIVE », compteur de jours du Québec, préchauffage interne désactivé, pixel d'ouverture optionnel.
 * Run with: npx tsx tests/warmup-limits.integration.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import nodemailer from "nodemailer";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { effectiveProspectLimit } from "../src/lib/prospect-limit";
import { getNextSendingAccount, hasSendingCapacity, recordAccountSend } from "../src/lib/email-account-rotation";
import { processWarmup, INTERNAL_WARMUP_ENABLED } from "../src/lib/warmup";
import { sendEmail, sendTestFromSendingAccount } from "../src/lib/email-sender";
import { quebecDateString, quebecWarmupDay } from "../src/lib/quebec-time";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "e".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
const db = installFakePrisma();

const sent: Array<Record<string, unknown>> = [];
const transports: unknown[] = [];
(nodemailer as unknown as { createTransport: unknown }).createTransport = (cfg: unknown) => {
  transports.push(cfg);
  return { sendMail: async (o: Record<string, unknown>) => { sent.push(o); return {}; } };
};

const today = quebecDateString();
const ADDRESS = { address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" };

function box(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, workspaceId: "ws", email: `${id}@essayerlume.com`, displayName: "Olivier | Lume", domain: "essayerlume.com",
    smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: `${id}@essayerlume.com`, smtpPass: encrypt("app"),
    status: "WARMING", dailyLimit: 5, warmupProspectLimit: 5, sentToday: 0, sentTodayDate: today, totalSent: 0,
    lastUsedAt: null, warmupStartedAt: new Date("2026-11-27T01:34:51Z"), warmupDayNumber: 0, bounceCount: 0, sortOrder: 0,
    ...extra,
  };
}

function seed(boxes: Record<string, unknown>[], automation: Record<string, unknown> = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  sent.length = 0;
  transports.length = 0;
  db._tables.emailAccount = boxes;
  db._tables.appSettings = [{ id: "s", workspaceId: "ws", data: { company: { name: "Lume", ...ADDRESS }, email: { provider: "smtp" }, automation } }];
  db._tables.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "ENRICHED", emailStatus: "valid" }];
  db._tables.campaign = [{ id: "c1", workspaceId: "ws", name: "Gestionnaires" }];
  db._tables.campaignContact = [{ id: "cc1", campaignId: "c1", prospectId: "p1", createdAt: new Date() }];
}

// ─── Limite effective ───

test("limite effective : préchauffage = min(plafond, limite/jour), 0 = aucune, active = limite/jour", () => {
  assert.equal(effectiveProspectLimit({ status: "WARMING", dailyLimit: 30, warmupProspectLimit: 5 }), 5);
  assert.equal(effectiveProspectLimit({ status: "WARMING", dailyLimit: 3, warmupProspectLimit: 10 }), 3);
  assert.equal(effectiveProspectLimit({ status: "WARMING", dailyLimit: 30, warmupProspectLimit: 0 }), 0);
  assert.equal(effectiveProspectLimit({ status: "WARMING", dailyLimit: 30 }), 5, "défaut 5");
  assert.equal(effectiveProspectLimit({ status: "ACTIVE", dailyLimit: 30, warmupProspectLimit: 0 }), 30);
  assert.equal(effectiveProspectLimit({ status: "PAUSED", dailyLimit: 30 }), 0);
});

// ─── Rotation ───

test("préchauffage, plafond 5 (limite/jour 30) : 5 envois puis plus rien", async () => {
  seed([box("a", { dailyLimit: 30 })]);
  for (let i = 0; i < 5; i++) {
    const acc = await getNextSendingAccount("ws");
    assert.equal(acc?.id, "a");
    await recordAccountSend("a");
  }
  assert.equal(await getNextSendingAccount("ws"), null);
  assert.equal(await hasSendingCapacity("ws"), false);
});

test("boîte à 0 : sautée, la suivante prend le relais ; toutes à 0 → aucune boîte", async () => {
  seed([box("zero", { warmupProspectLimit: 0 }), box("b", { lastUsedAt: new Date() })]);
  assert.equal((await getNextSendingAccount("ws"))?.id, "b");
  seed([box("z1", { warmupProspectLimit: 0 }), box("z2", { warmupProspectLimit: 0 })]);
  assert.equal(await getNextSendingAccount("ws"), null);
  assert.equal(await hasSendingCapacity("ws"), false);
  const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(r.deferred, true, "campagne reportée, rien n'est envoyé");
  assert.equal(sent.length, 0);
});

test("aucun passage automatique en « ACTIVE », même à la limite (5 envois sur 5)", async () => {
  seed([box("a")]);
  for (let i = 0; i < 5; i++) await recordAccountSend("a");
  assert.equal(db._tables.emailAccount[0].status, "WARMING");
});

// ─── Compteur de jours du Québec ───

test("jour de préchauffage = jours de calendrier du Québec (début 26 nov. 20 h 34 → lundi 30 nov. = J5)", () => {
  const start = new Date("2026-11-27T01:34:51Z"); // 26 nov., 20 h 34 au Québec
  assert.equal(quebecWarmupDay(start, new Date("2026-11-27T03:00:00Z")), 1, "même soirée = J1");
  assert.equal(quebecWarmupDay(start, new Date("2026-11-30T14:00:00Z")), 5);
  assert.equal(quebecWarmupDay(null), 0);
});

test("entre 19 h et minuit : même jour, compteur du jour pas remis à zéro", async () => {
  const at1830 = new Date("2026-11-29T23:30:00Z"); // 29 nov., 18 h 30 au Québec (déjà le 29 en UTC)
  const at2230 = new Date("2026-11-30T03:30:00Z"); // 29 nov., 22 h 30 au Québec (déjà le 30 en UTC)
  assert.equal(quebecDateString(at1830), quebecDateString(at2230));
  assert.equal(quebecWarmupDay(new Date("2026-11-27T01:34:51Z"), at1830), quebecWarmupDay(new Date("2026-11-27T01:34:51Z"), at2230));
  // La rotation compare à la date du Québec : 5 envois faits aujourd'hui restent comptés
  seed([box("a", { sentToday: 5 })]);
  assert.equal(await getNextSendingAccount("ws"), null);
  assert.equal(db._tables.emailAccount[0].sentToday, 5);
});

test("nouvelle journée : compteur à zéro et jour de préchauffage recalculé depuis la date de début", async () => {
  seed([box("a", { sentToday: 5, sentTodayDate: "2026-11-01", warmupDayNumber: 0 })]);
  const acc = await getNextSendingAccount("ws");
  assert.equal(acc?.id, "a");
  const row = db._tables.emailAccount[0];
  assert.equal(row.sentToday, 0);
  assert.equal(row.sentTodayDate, today);
  assert.equal(row.warmupDayNumber, quebecWarmupDay(new Date("2026-11-27T01:34:51Z")));
});

// ─── Préchauffage interne désactivé ───

test("préchauffage interne désactivé : aucun envoi entre les boîtes, rien ne change", async () => {
  assert.equal(INTERNAL_WARMUP_ENABLED, false);
  seed([box("a"), box("b"), box("c")]);
  const before = JSON.stringify(db._tables.emailAccount);
  const r = await processWarmup();
  assert.deepEqual(r, { sent: 0, promoted: 0, errors: [], disabled: true });
  assert.equal(transports.length, 0);
  assert.equal(JSON.stringify(db._tables.emailAccount), before);
});

test("en-tête X-LN-Warmup retiré ; aucune tâche planifiée n'appelle le préchauffage", () => {
  assert.ok(!fs.readFileSync("src/lib/warmup.ts", "utf8").includes("X-LN-Warmup"));
  assert.ok(!/warmup/i.test(fs.readFileSync("src/lib/scheduler.ts", "utf8")));
  assert.ok(!/warmup/i.test(fs.readFileSync("vercel.json", "utf8")));
});

// ─── Suivi des ouvertures ───

test("suivi des ouvertures désactivé (défaut) : aucun pixel ; clics et désabonnement présents", async () => {
  seed([box("a")]);
  const r = await sendEmail("p1", "Lume", "Bonjour,\n\nVoir www.lumecrm.ca", "c1");
  assert.equal(r.success, true);
  const html = String(sent[0].html);
  assert.ok(!html.includes("/api/track/open/"), "pas de pixel");
  assert.equal((html.match(/<img/gi) || []).length, 0, "aucune image");
  assert.ok(html.includes("/api/track/click/"), "lien suivi");
  assert.ok(html.includes("/api/track/unsubscribe/"), "lien de désabonnement");
  assert.match(String((sent[0].headers as Record<string, string>)["List-Unsubscribe"]), /\/api\/track\/unsubscribe\//);
});

test("suivi des ouvertures désactivé : le courriel « Tester » n'a pas de pixel non plus", async () => {
  seed([box("a")]);
  const r = await sendTestFromSendingAccount("ws", { to: "olivier.perso@example.com", subject: "[TEST] Lume", body: "Bonjour" });
  assert.equal(r.success, true);
  assert.ok(!String(sent[0].html).includes("/api/track/open/"));
  assert.equal((String(sent[0].html).match(/<img/gi) || []).length, 0);
});

test("suivi des ouvertures activé : pixel présent", async () => {
  seed([box("a")], { trackOpens: true });
  await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.ok(String(sent[0].html).includes("/api/track/open/"));
});

run("Préchauffage externe : plafond, statut manuel, dates du Québec, pixel optionnel");
