/**
 * Follow-ups d'une campagne (Campagne → Message) : on peut tous les supprimer, et alors AUCUNE relance
 * ne part. Chemin réel : données enregistrées par la sauvegarde (followUpsUpdateData, celle de
 * PATCH /api/campaigns/[id]) → relances automatiques (processAutoFollowUps).
 * Run with: npx tsx tests/follow-ups.integration.test.ts
 */
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { processAutoFollowUps } from "../src/lib/process-scheduled-emails";
import { campaignFollowUpTemplates, followUpsUpdateData, sanitizeFollowUps } from "../src/lib/follow-up-templates";
import { quebecDateString } from "../src/lib/quebec-time";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "d".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
const db = installFakePrisma();

const sent: Array<Record<string, unknown>> = [];
(nodemailer as unknown as { createTransport: unknown }).createTransport = () => ({
  sendMail: async (opts: Record<string, unknown>) => { sent.push(opts); return { messageId: opts.messageId }; },
  verify: async () => true,
});
globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;

const ADDRESS = { address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" };
const AUTOMATION = { autoFollowUp: true, skipWeekends: false, followUpDelayDays: 3, followUpIntervalDays: 3, maxFollowUps: 3 };
const FU1 = { subject: "Petit suivi", body: "Bonjour {{company_name}}, je fais suite à mon message." };
const FU2 = { subject: "Dernier suivi", body: "Je ne veux pas insister, {{company_name}}." };

/** Une campagne active, un prospect qui a reçu le premier courriel il y a 10 jours, une boîte prête. */
function seed(campaign: Record<string, unknown>) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  sent.length = 0;
  const T = db._tables;
  T.appSettings = [{ id: "s", workspaceId: "ws", data: { company: { name: "Lume", email: "olivier@lume.test", ...ADDRESS }, automation: AUTOMATION } }];
  T.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "CONTACTED", emailStatus: "valid", city: "Laval" }];
  T.campaign = [{
    id: "c1", workspaceId: "ws", name: "Gestionnaires", status: "ACTIVE", emailSubject: "Lume", emailBody: "Bonjour",
    followUps: [], followUpSubject: null, followUpBody: null, ...campaign,
  }];
  T.campaignContact = [{ id: "cc1", campaignId: "c1", prospectId: "p1", createdAt: new Date() }];
  T.emailAccount = [{
    id: "b1", workspaceId: "ws", email: "olivier@essayerlume.com", displayName: "Olivier", domain: "essayerlume.com",
    smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: "olivier@essayerlume.com", smtpPass: encrypt("app"), status: "ACTIVE",
    dailyLimit: 20, sentToday: 0, sentTodayDate: quebecDateString(), totalSent: 0, lastUsedAt: null, sortOrder: 0, bounceCount: 0,
  }];
  T.emailActivity = [{
    id: "a1", prospectId: "p1", campaignId: "c1", emailAccountId: "b1", sentAt: new Date(Date.now() - 10 * 86_400_000),
    bounce: false, replyReceived: false, unsubscribed: false,
  }];
}

/** Sauvegarde de Campagne → Message, comme PATCH /api/campaigns/[id] avec { followUps }. */
function save(followUps: unknown) {
  Object.assign(db._tables.campaign[0], followUpsUpdateData(followUps));
}

test("témoin : un follow-up enregistré part bien (le chemin d'envoi est atteint)", async () => {
  seed({});
  save([FU1]);
  await processAutoFollowUps();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Petit suivi");
});

test("tous les follow-ups supprimés → aucune relance, et les anciens champs sont vidés", async () => {
  // Campagne telle qu'en prod : un follow-up dans la liste ET dans les anciens champs
  seed({ followUps: [FU1], followUpSubject: FU1.subject, followUpBody: FU1.body });
  save([]);
  const c = db._tables.campaign[0];
  assert.deepEqual(c.followUps, []);
  assert.equal(c.followUpSubject, null, "l'ancien sujet ne doit pas faire revenir la relance");
  assert.equal(c.followUpBody, null);
  await processAutoFollowUps();
  assert.equal(sent.length, 0, "aucune relance ne part");
  assert.equal(db._tables.emailActivity.length, 1, "aucun envoi enregistré");
});

test("supprimer le follow-up 1 sur 2 → le follow-up 2 devient la première relance", async () => {
  seed({});
  save([FU1, FU2]);
  save([FU2]);
  await processAutoFollowUps();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Dernier suivi");
  assert.equal(db._tables.campaign[0].followUpSubject, "Dernier suivi");
});

test("follow-up incomplet (sujet sans corps, ou corps sans sujet, ou vide) → jamais envoyé", async () => {
  for (const draft of [{ subject: "Suivi", body: "" }, { subject: "", body: "Bonjour" }, { subject: "  ", body: " \n " }, { subject: "", body: "" }]) {
    seed({});
    save([draft]);
    assert.equal(db._tables.campaign[0].followUpSubject, null);
    await processAutoFollowUps();
    assert.equal(sent.length, 0, `brouillon ${JSON.stringify(draft)} : rien ne part`);
    assert.deepEqual(db._tables.campaign[0].followUps, [draft], "le brouillon reste enregistré pour être complété");
  }
});

test("ancienne campagne (liste jamais remplie, follow-up dans les anciens champs) → la relance part toujours", async () => {
  seed({ followUps: [], followUpSubject: FU1.subject, followUpBody: FU1.body });
  await processAutoFollowUps();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Petit suivi");
});

test("liste reçue du navigateur nettoyée : 5 au plus, chaînes seulement", () => {
  const raw = [FU1, { subject: 42, body: null }, "x", null, FU2, FU1, FU2];
  const clean = sanitizeFollowUps(raw);
  assert.equal(clean.length, 5);
  assert.deepEqual(clean[1], { subject: "", body: "" });
  assert.deepEqual(clean[2], { subject: "", body: "" });
  assert.deepEqual(sanitizeFollowUps("pas une liste"), []);
  assert.deepEqual(campaignFollowUpTemplates({ followUps: raw, followUpSubject: null, followUpBody: null }), [FU1, FU2]);
});

run("Follow-ups : supprimables, aucune relance quand il n'y en a plus");
