/**
 * Preuve : avec 0 boîte d'envoi disponible, AUCUN courriel ne part — en particulier rien depuis
 * le SMTP principal (admin@lumecrm.net), ni par Resend — et les envois restent en file pour le lendemain.
 * Chemins couverts : sendEmail (tous fournisseurs), envois planifiés de campagne, relances automatiques.
 * Run with: npx tsx tests/no-sender-available.integration.test.ts
 */
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { sendEmail, canSendEmail, sendTestFromSendingAccount, NO_SENDER_AVAILABLE } from "../src/lib/email-sender";
import { processScheduledEmails, processAutoFollowUps, queueRemainingForTomorrow } from "../src/lib/process-scheduled-emails";
import { quebecDateString } from "../src/lib/quebec-time";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "d".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
// Pièges : tout ce qui pourrait servir de repli est configuré et prêt à envoyer
process.env.RESEND_API_KEY = "re_test_piege";
process.env.SMTP_HOST = "smtp.gmail.com";
process.env.SMTP_USER = "admin@lumecrm.net";
process.env.SMTP_PASS = "principal";
const db = installFakePrisma();

// Nodemailer intercepté : chaque transport créé et chaque courriel « envoyé »
const transports: Array<{ auth?: { user?: string } }> = [];
const sent: Array<Record<string, unknown>> = [];
(nodemailer as unknown as { createTransport: unknown }).createTransport = (cfg: { auth?: { user?: string } }) => {
  transports.push(cfg);
  return {
    sendMail: async (opts: Record<string, unknown>) => { sent.push(opts); return { messageId: opts.messageId }; },
    verify: async () => true,
  };
};
// Tout appel réseau (Resend, Gmail API…) est noté
const fetches: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetches.push(String(url));
  return new Response("{}", { status: 200 });
}) as typeof fetch;

const LUMECRM = /lumecrm\.net/i;
const ADDRESS = { address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" };
const today = quebecDateString();

type Box = "none" | "paused" | "full" | "warming-full" | "available";

function seed(provider: string, box: Box) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  transports.length = 0;
  sent.length = 0;
  fetches.length = 0;
  const T = db._tables;
  T.appSettings = [{
    id: "s", workspaceId: "ws",
    data: {
      company: { name: "Lume", email: "Admin@lumecrm.net", ...ADDRESS },
      email: { provider, smtpHost: "smtp.gmail.com", smtpPort: "587", smtpUser: "admin@lumecrm.net", smtpPass: encrypt("principal"), senderEmail: "admin@lumecrm.net" },
    },
  }];
  T.prospect = [
    { id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "ENRICHED", emailStatus: "valid", city: "Laval" },
    { id: "p2", workspaceId: "ws", companyName: "Roy Immeubles", email: "info@roy.ca", status: "ENRICHED", emailStatus: "valid", city: "Québec" },
  ];
  T.campaign = [{ id: "c1", workspaceId: "ws", name: "Gestionnaires", status: "ACTIVE", emailSubject: "Lume", emailBody: "Bonjour {{company_name}}" }];
  T.campaignContact = [
    { id: "cc1", campaignId: "c1", prospectId: "p1", createdAt: new Date() },
    { id: "cc2", campaignId: "c1", prospectId: "p2", createdAt: new Date() },
  ];
  const acc = (id: string, email: string, extra: Record<string, unknown>) => ({
    id, workspaceId: "ws", email, displayName: "Olivier", domain: email.split("@")[1],
    smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: email, smtpPass: encrypt("app"),
    dailyLimit: 5, sentToday: 0, sentTodayDate: today, totalSent: 0, lastUsedAt: null, sortOrder: 0, bounceCount: 0, ...extra,
  });
  T.emailAccount =
    box === "none" ? []
    : box === "paused" ? [acc("b1", "olivier@essayerlume.com", { status: "PAUSED" })]
    : box === "full" ? [acc("b1", "olivier@essayerlume.com", { status: "ACTIVE", sentToday: 5 }), acc("b2", "olivier@logiciellume.com", { status: "ACTIVE", sentToday: 5 })]
    : box === "warming-full" ? [acc("b1", "olivier@lumegestion.com", { status: "WARMING", warmupDayNumber: 1, warmupStartedAt: new Date(), sentToday: 5 })]
    : [acc("b1", "olivier@essayerlume.com", { status: "ACTIVE" })];
}

function assertNothingLeft(label: string) {
  assert.equal(transports.length, 0, `${label} : aucun transport SMTP ne doit être ouvert`);
  assert.equal(sent.length, 0, `${label} : aucun courriel ne doit partir`);
  assert.equal(fetches.length, 0, `${label} : aucun appel Resend / Gmail API`);
  assert.equal(db._tables.emailActivity?.length ?? 0, 0, `${label} : aucun envoi enregistré`);
}

// ─── sendEmail, pour chaque fournisseur de Paramètres → Courriel ───

for (const provider of ["smtp", "resend", "gmail_oauth", "gmail"]) {
  for (const box of ["none", "paused", "full", "warming-full"] as Box[]) {
    test(`sendEmail — fournisseur « ${provider} », boîtes : ${box} → reporté, rien ne part de lumecrm.net`, async () => {
      seed(provider, box);
      const can = await canSendEmail("ws");
      assert.equal(can.allowed, false);
      assert.equal(can.reason, NO_SENDER_AVAILABLE);
      const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
      assert.deepEqual(r, { success: false, error: NO_SENDER_AVAILABLE, deferred: true });
      assertNothingLeft(`${provider}/${box}`);
    });
  }
}

// ─── Envoi planifié de campagne : reste en file, repart le lendemain par une boîte d'envoi ───

test("envoi planifié, 0 boîte : reste PENDING, reporté de 24 h, 0 envoyé, 0 échec, rien depuis lumecrm.net", async () => {
  seed("smtp", "none");
  const due = new Date(Date.now() - 60_000);
  db._tables.scheduledEmail = [{ id: "se1", workspaceId: "ws", campaignId: "c1", scheduledFor: due, status: "PENDING", snapshotProspectIds: ["p1", "p2"], sentCount: 0, failedCount: 0 }];
  await processScheduledEmails();
  const se = db._tables.scheduledEmail[0];
  assert.equal(se.status, "PENDING");
  assert.ok((se.scheduledFor as Date).getTime() > Date.now() + 23 * 3600_000, "reporté au lendemain");
  assert.equal(se.sentCount, 0);
  assert.equal(se.failedCount, 0, "aucun contact compté en échec (pas de perte)");
  assert.match(String(se.error), /reportée au lendemain/);
  assertNothingLeft("planifié");

  // Le lendemain, une boîte est disponible : les 2 contacts partent, depuis la boîte d'envoi seulement
  db._tables.emailAccount = [];
  const rows = db._tables.scheduledEmail;
  seed("smtp", "available");
  db._tables.scheduledEmail = rows;
  rows[0].scheduledFor = new Date(Date.now() - 1000);
  await processScheduledEmails();
  assert.equal(rows[0].status, "SENT");
  assert.equal(rows[0].sentCount, 2);
  assert.equal(sent.length, 2);
  for (const m of sent) {
    assert.match(String(m.from), /olivier@essayerlume\.com/);
    assert.doesNotMatch(String(m.from) + String(m.replyTo), LUMECRM);
  }
  for (const tr of transports) assert.doesNotMatch(String(tr.auth?.user), LUMECRM);
});

// ─── Bouton « Envoyer » interrompu : les contacts restants passent en file ───

test("envoi manuel interrompu : contacts restants en file pour demain, puis envoyés par la boîte d'envoi", async () => {
  seed("smtp", "none");
  await queueRemainingForTomorrow("ws", "c1", ["p1", "p2"]);
  await queueRemainingForTomorrow("ws", "c1", ["p2"]); // second clic : pas de doublon
  const rows = db._tables.scheduledEmail;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].snapshotProspectIds, ["p1", "p2"]);
  assert.equal(rows[0].status, "PENDING");
  assert.ok((rows[0].scheduledFor as Date).getTime() > Date.now() + 23 * 3600_000);
  assertNothingLeft("mise en file");

  // Le lendemain : la file part par la boîte d'envoi
  seed("smtp", "available");
  db._tables.scheduledEmail = rows;
  rows[0].scheduledFor = new Date(Date.now() - 1000);
  await processScheduledEmails();
  assert.equal(rows[0].status, "SENT");
  assert.equal(sent.length, 2);
  for (const m of sent) assert.doesNotMatch(String(m.from), LUMECRM);
});

// ─── Bouton « Tester » ───

const TEST_MSG = { to: "olivier.perso@example.com", subject: "[TEST] Lume", body: "Bonjour Acme Corp,\n\nUn mot rapide." };

for (const box of ["none", "paused", "full", "warming-full"] as Box[]) {
  test(`« Tester », boîtes : ${box} → refusé, rien depuis lumecrm.net ni Resend`, async () => {
    seed("resend", box);
    const r = await sendTestFromSendingAccount("ws", TEST_MSG);
    assert.deepEqual(r, { success: false, error: NO_SENDER_AVAILABLE });
    assertNothingLeft(`Tester/${box}`);
  });
}

test("« Tester » = courriel de campagne : mêmes From, Reply-To, en-têtes, pied et désabonnement", async () => {
  seed("resend", "available");
  const body = "Bonjour Gestion JT,\n\nUn mot rapide : www.lumecrm.ca";
  const campaign = await sendEmail("p1", "Lume", body, "c1");
  assert.equal(campaign.success, true);
  const test = await sendTestFromSendingAccount("ws", { to: "olivier.perso@example.com", subject: "[TEST] Lume", body });
  assert.equal(test.success, true);
  assert.equal(sent.length, 2);
  const [c, t] = sent;
  assert.equal(t.from, c.from);
  assert.equal(t.replyTo, c.replyTo);
  assert.deepEqual(Object.keys(t.headers as object).sort(), Object.keys(c.headers as object).sort());
  assert.match(String((t.headers as Record<string, string>)["List-Unsubscribe"]), /^<https:\/\/app\.leadnova\.test\/api\/track\/unsubscribe\/test-/);
  assert.match(String(t.messageId), /^<lume\..+@essayerlume\.com>$/);
  assert.deepEqual(t.attachments, c.attachments);
  // Même HTML et même texte, à l'identifiant de suivi près
  const norm = (x: unknown) => String(x).replace(/\/api\/track\/(open|unsubscribe|click)\/[^/"?\s>]+/g, "/api/track/$1/ID").replace(/((?:\?|&amp;|&)(?:u|s)=)[^&"\s]+/g, "$1X");
  assert.equal(norm(t.html), norm(c.html));
  assert.equal(norm(t.text), norm(c.text));
  for (const m of sent) assert.doesNotMatch(String(m.from) + String(m.replyTo), /resend\.dev|lumecrm\.net/i);
  assert.equal(fetches.length, 0, "pas de Resend");
  assert.equal(db._tables.emailActivity.length, 1, "le test ne crée pas d'envoi de campagne");
});

test("sans adresse postale : « Tester » ET le vrai courriel de campagne partent, pied sans ligne d'adresse", async () => {
  seed("smtp", "available");
  const company = (db._tables.appSettings[0].data as Record<string, Record<string, string>>).company;
  for (const k of ["address", "city", "province", "postalCode"]) company[k] = "";
  const r = await sendTestFromSendingAccount("ws", TEST_MSG);
  assert.equal(r.success, true);
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].from), /olivier@essayerlume\.com/);
  assert.doesNotMatch(String(sent[0].text), /undefined|null|H2X|Canada/, "pied sans ligne d'adresse ni trou");
  // Le vrai courriel de campagne part aussi
  const campaign = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(campaign.success, true);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(String(sent[1].text), /undefined|null|H2X|Canada/);
  assert.equal(db._tables.emailActivity.length, 1, "envoi de campagne enregistré");
});

test("sans adresse postale : l'envoi planifié et la relance automatique partent", async () => {
  seed("smtp", "available");
  withAutomation();
  const company = (db._tables.appSettings[0].data as Record<string, Record<string, string>>).company;
  for (const k of ["address", "city", "province", "postalCode"]) company[k] = "";
  // Envoi planifié de la campagne vers p2
  db._tables.scheduledEmail = [{ id: "se1", workspaceId: "ws", campaignId: "c1", scheduledFor: new Date(Date.now() - 60_000), status: "PENDING", snapshotProspectIds: ["p2"], sentCount: 0, failedCount: 0 }];
  await processScheduledEmails();
  assert.equal(db._tables.scheduledEmail[0].status, "SENT");
  assert.equal(sent.length, 1);
  // Relance automatique de p1, contacté il y a 10 jours
  Object.assign(db._tables.campaign[0], { followUpSubject: "Relance", followUpBody: "Petit suivi" });
  db._tables.emailActivity.push({ id: "a-old", prospectId: "p1", campaignId: "c1", emailAccountId: "b1", sentAt: new Date(Date.now() - 10 * 86_400_000), bounce: false, replyReceived: false, unsubscribed: false });
  const r = await processAutoFollowUps();
  assert.deepEqual(r.errors, []);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].subject, "Relance");
});

test("« Tester », boîte disponible → part de la boîte d'envoi, compté dans sa journée", async () => {
  seed("smtp", "available");
  const r = await sendTestFromSendingAccount("ws", TEST_MSG);
  assert.equal(r.success, true);
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].from), /olivier@essayerlume\.com/);
  assert.equal(sent[0].replyTo, "olivier@essayerlume.com");
  assert.equal(transports[0].auth?.user, "olivier@essayerlume.com");
  assert.equal(fetches.length, 0, "pas de Resend");
  const box = db._tables.emailAccount[0];
  assert.equal(box.sentToday, 1);
  assert.equal(box.status, "ACTIVE");
  assert.equal(db._tables.emailSendLog[0].type, "test");
});

// ─── Relances automatiques ───

// Relances auto activées, fin de semaine incluse (le test peut tourner un samedi)
const AUTOMATION = { autoFollowUp: true, skipWeekends: false, followUpDelayDays: 3, followUpIntervalDays: 3, maxFollowUps: 2 };
const withAutomation = () => Object.assign(db._tables.appSettings[0].data as Record<string, unknown>, { automation: AUTOMATION });

test("relances automatiques, 0 boîte : aucune relance ne part, rien depuis lumecrm.net", async () => {
  seed("smtp", "none");
  withAutomation();
  const old = new Date(Date.now() - 10 * 86_400_000);
  Object.assign(db._tables.campaign[0], { followUpEnabled: true, followUpSubject: "Relance", followUpBody: "Petit suivi", followUpDelayDays: 3, followUpIntervalDays: 3, maxFollowUps: 2 });
  db._tables.emailActivity = [
    { id: "a1", prospectId: "p1", campaignId: "c1", emailAccountId: "b-old", sentAt: old, bounce: false, replyReceived: false, unsubscribed: false },
  ];
  await processAutoFollowUps();
  assert.equal(transports.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(fetches.length, 0);
  assert.equal(db._tables.emailActivity.length, 1, "aucune relance enregistrée");

  // Témoin : même situation avec une boîte disponible → la relance part, depuis la boîte d'envoi
  const activities = db._tables.emailActivity;
  const campaign = db._tables.campaign[0];
  seed("smtp", "available");
  withAutomation();
  db._tables.emailActivity = activities;
  Object.assign(db._tables.campaign[0], campaign);
  await processAutoFollowUps();
  assert.ok(sent.length >= 1, "la relance part quand une boîte est disponible (le chemin est bien atteint)");
  for (const m of sent) assert.doesNotMatch(String(m.from), LUMECRM);
});

run("0 boîte d'envoi disponible : rien ne part de lumecrm.net");
