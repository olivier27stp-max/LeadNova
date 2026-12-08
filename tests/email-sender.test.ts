/**
 * Envoi : jamais par le SMTP principal, Message-ID enregistré, Reply-To = boîte d'envoi, adresse postale facultative.
 * Run with: npx tsx tests/email-sender.test.ts
 */
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { sendEmail, canSendEmail, NO_SENDER_AVAILABLE } from "../src/lib/email-sender";
import { quebecDateString } from "../src/lib/quebec-time";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "c".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
const db = installFakePrisma();

// Nodemailer simulé : on note chaque transport créé et chaque courriel
const transports: Array<{ auth?: { user?: string } }> = [];
const sent: Array<Record<string, unknown>> = [];
(nodemailer as unknown as { createTransport: unknown }).createTransport = (cfg: { auth?: { user?: string } }) => {
  transports.push(cfg);
  return { sendMail: async (opts: Record<string, unknown>) => { sent.push(opts); return { messageId: opts.messageId }; } };
};

const FULL_ADDRESS = { address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" };

function seed(opts: { accounts?: boolean; company?: Record<string, string>; sentToday?: number } = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  transports.length = 0;
  sent.length = 0;
  const T = db._tables;
  T.appSettings = [{
    id: "s",
    workspaceId: "ws",
    data: {
      company: { name: "Lume", email: "Admin@lumecrm.net", ...(opts.company ?? FULL_ADDRESS) },
      email: { provider: "smtp", smtpHost: "smtp.gmail.com", smtpPort: "587", smtpUser: "admin@lumecrm.net", smtpPass: encrypt("principal") },
    },
  }];
  T.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "ENRICHED", emailStatus: "valid" }];
  T.campaignContact = [{ id: "cc1", campaignId: "c1", prospectId: "p1", createdAt: new Date() }];
  T.campaign = [{ id: "c1", workspaceId: "ws", name: "Gestionnaires" }];
  T.emailAccount = opts.accounts === false ? [] : [{
    id: "boxA", workspaceId: "ws", email: "olivier@essayerlume.com", displayName: "Olivier", domain: "essayerlume.com",
    smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: "olivier@essayerlume.com", smtpPass: encrypt("app"),
    status: "ACTIVE", dailyLimit: 30, sentToday: opts.sentToday ?? 0, sentTodayDate: quebecDateString(), totalSent: 0, lastUsedAt: null,
  }];
}

test("boîte disponible : From et Reply-To = boîte d'envoi, Message-ID posé et enregistré", async () => {
  seed();
  const r = await sendEmail("p1", "Lume", "Bonjour Jean", "c1");
  assert.deepEqual(r, { success: true });
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].from), /olivier@essayerlume\.com/);
  assert.equal(sent[0].replyTo, "olivier@essayerlume.com");
  assert.equal(transports[0].auth?.user, "olivier@essayerlume.com");
  const activity = db._tables.emailActivity[0];
  assert.match(String(sent[0].messageId), /^<lume\..+@essayerlume\.com>$/);
  assert.equal(activity.messageId, sent[0].messageId);
  assert.equal(activity.emailAccountId, "boxA");
  assert.equal(activity.campaignId, "c1");
  assert.ok(JSON.stringify(sent[0].headers).includes("List-Unsubscribe"));
  assert.ok(String(sent[0].text).includes("H2X 1Y4"), "adresse postale dans le courriel");
});

test("aucune boîte d'envoi : reporté, le SMTP principal (admin@lumecrm.net) n'est jamais utilisé", async () => {
  seed({ accounts: false });
  const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(r.success, false);
  assert.equal(r.deferred, true);
  assert.equal(r.error, NO_SENDER_AVAILABLE);
  assert.equal(transports.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(db._tables.emailActivity?.length ?? 0, 0);
});

test("boîtes à leur limite du jour : canSendEmail refuse, sendEmail reporte sans repli", async () => {
  seed({ sentToday: 30 });
  const can = await canSendEmail("ws");
  assert.equal(can.allowed, false);
  assert.equal(can.reason, NO_SENDER_AVAILABLE);
  const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
  assert.equal(r.deferred, true);
  assert.equal(transports.length, 0);
});

test("adresse postale incomplète ou vide : le courriel part quand même, sans ligne d'adresse", async () => {
  const companies: Record<string, string>[] = [{ address: "123 rue Principale", city: "Montréal" }, { address: "", city: "", province: "", postalCode: "" }];
  for (const company of companies) {
    seed({ company });
    const r = await sendEmail("p1", "Lume", "Bonjour", "c1");
    assert.deepEqual(r, { success: true });
    assert.equal(sent.length, 1);
    const footer = String(sent[0].text) + String(sent[0].html);
    assert.doesNotMatch(footer, /123 rue Principale|Canada|undefined/, "aucune adresse partielle ni trou dans le pied");
  }
});

test("aucun logo défini : le courriel part sans pièce jointe ni image de logo", async () => {
  seed();
  const r = await sendEmail("p1", "Lume", "Bonjour Jean", "c1");
  assert.deepEqual(r, { success: true });
  assert.deepEqual(sent[0].attachments, []);
  assert.ok(!String(sent[0].html).includes("cid:company-logo"));
});

run("Envoi : boîtes d'envoi, Message-ID, adresse postale facultative");
