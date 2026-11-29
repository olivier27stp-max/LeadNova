/**
 * Réponse positive → Pipeline (Prisma et Slack simulés) : statut « Répondu », colonne « Réponse positive »,
 * campagne d'origine et date de la première réponse ; pas de doublon, jamais de recul ; Pipeline et Slack
 * indépendants (l'un échoue, l'autre se fait quand même) ; message Slack avec téléphone, campagne et lien vers la carte.
 * Run with: npx tsx tests/positive-reply-pipeline.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { recordReplyClassification } from "../src/lib/reply-classifier";
import { processSlackQueue, updateSlackSettings } from "../src/lib/slack-notifications";

process.env.ENCRYPTION_KEY = "d".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
delete process.env.ANTHROPIC_API_KEY;

const fake = installFakePrisma();
const db = fake;

// Pannes simulées : « modèle.méthode » → lance une erreur
const failing = new Set<string>();
(globalThis as unknown as { prisma: unknown }).prisma = new Proxy({}, {
  get(_t, model: string) {
    if (model === "_tables" || model === "then") return (fake as unknown as Record<string, unknown>)[model];
    const m = (fake as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>)[model];
    return new Proxy(m, {
      get(target, method: string) {
        if (failing.has(`${model}.${method}`)) return async () => { throw new Error(`panne simulée ${model}.${method}`); };
        return target[method];
      },
    });
  },
});

const WEBHOOK = "https://hooks.slack.com/services/TP/BP/secretP0000";
const positiveAi = async () => ({ category: "positive" as const, confidence: 0.93, reason: "Veut un appel" });
const R1 = new Date("2026-11-30T14:12:00Z");
const R2 = new Date("2026-12-01T16:40:00Z");

async function reset(prospect: Record<string, unknown> = {}) {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  failing.clear();
  const T = db._tables;
  T.workspaceMember = [{ id: "m1", workspaceId: "ws", userId: "admin", role: "OWNER" }];
  T.appSettings = [{ id: "s1", workspaceId: "ws", data: { email: { smtpUser: "olivier@lume.ca" } } }];
  T.prospect = [{
    id: "p1", workspaceId: "ws", companyName: "Lavage Pro", ownerName: "Marie Roy", email: "marie@lavagepro.ca",
    phone: "514-555-0199", status: "CONTACTED", salesStage: null, positiveReplyAt: null, positiveReplyCampaignId: null, ...prospect,
  }];
  T.campaign = [{ id: "c1", workspaceId: "ws", name: "Lavage 3 ans et moins" }];
  T.emailAccount = [{ id: "acc1", workspaceId: "ws", email: "olivier@essayerlume.com" }];
  T.emailActivity = [
    { id: "a1", prospectId: "p1", campaignId: "c1", emailAccountId: "acc1", sentAt: new Date("2026-11-30T13:00:00Z"), replyReceived: true, bounce: false, unsubscribed: false },
    { id: "a2", prospectId: "p1", campaignId: "c1", emailAccountId: "acc1", sentAt: new Date("2026-11-30T13:00:00Z"), replyReceived: true, bounce: false, unsubscribed: false },
  ];
  const r = await updateSlackSettings("ws", { enabled: true, webhookUrl: WEBHOOK }, "admin");
  assert.equal(r.ok, true, JSON.stringify(r));
}

const reply = (activityId: string, messageId: string, receivedAt: Date) =>
  recordReplyClassification(activityId, "p1", "Oui, appelez-moi demain\n\nMarie", "ws", { messageId, receivedAt }, positiveAi);

const p1 = () => db._tables.prospect[0];
const stageLogs = () => (db._tables.activityLog ?? []).filter((l) => l.action === "sales_stage");

function slackFetch(status = 200) {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body) });
    return new Response(status === 200 ? "ok" : "no_service", { status });
  }) as unknown as typeof fetch;
  return { calls, deps: { fetchImpl, sleep: async () => {} } };
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const [log, err] = [console.log, console.error];
  console.log = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = err; }
};

test("réponse positive → « Répondu », colonne « Réponse positive », campagne et date ; Slack avec téléphone, campagne, lien vers la carte", async () => {
  await reset();
  await reply("a1", "<r1@lavagepro.ca>", R1);
  assert.equal(p1().status, "REPLIED");
  assert.equal(p1().salesStage, "POSITIVE_REPLY");
  assert.equal((p1().positiveReplyAt as Date).toISOString(), R1.toISOString(), "date du courriel, pas du traitement");
  assert.equal(p1().positiveReplyCampaignId, "c1");
  assert.equal(stageLogs().length, 1);
  assert.deepEqual(stageLogs()[0].metadata, { from: "", to: "POSITIVE_REPLY" });

  const slack = slackFetch();
  assert.deepEqual(await processSlackQueue(slack.deps), { sent: 1, failed: 0, skipped: 0 });
  const body = slack.calls[0].body;
  for (const s of ["🟢 Réponse positive", "Marie Roy", "Lavage Pro", "Téléphone", "514-555-0199", "Lavage 3 ans et moins", "https://app.leadnova.test/funnel?open=p1", "Ouvrir dans le Pipeline"]) {
    assert.ok(body.includes(s), `manque : ${s}`);
  }
});

test("deux réponses positives : pas de doublon dans le Pipeline, la date de la PREMIÈRE est gardée ; 2 notifications Slack", async () => {
  await reset();
  await reply("a1", "<r1@lavagepro.ca>", R1);
  await reply("a2", "<r2@lavagepro.ca>", R2);
  assert.equal(p1().salesStage, "POSITIVE_REPLY");
  assert.equal(stageLogs().length, 1, "une seule entrée d'historique");
  assert.equal(db._tables.prospect.length, 1);
  assert.equal((p1().positiveReplyAt as Date).toISOString(), R1.toISOString());
  assert.equal(db._tables.slackNotification.length, 2, "chaque nouvelle réponse positive est notifiée");
  // La même réponse relue (même Message-ID) : rien de plus
  await reply("a1", "<r1@lavagepro.ca>", R1);
  assert.equal(db._tables.slackNotification.length, 2);
  assert.equal(stageLogs().length, 1);
});

for (const [stage, status] of [["SETTING_BOOKED", "CONTACTED"], ["DEMO_DONE", "REPLIED"], ["WON", "QUALIFIED"], ["LOST", "CONTACTED"]] as const) {
  test(`déjà à « ${stage} » : pas de recul vers « Réponse positive »`, async () => {
    await reset({ salesStage: stage, status });
    await quiet(() => reply("a1", "<r1@lavagepro.ca>", R1));
    assert.equal(p1().salesStage, stage);
    assert.equal(stageLogs().length, 0);
    assert.equal(p1().status, status === "QUALIFIED" ? "QUALIFIED" : "REPLIED", "un client payant reste QUALIFIED");
    assert.equal(db._tables.slackNotification.length, 1, "la notification part quand même");
  });
}

test("le Pipeline échoue : la notification Slack est quand même mise en file", async () => {
  await reset();
  failing.add("prospect.findUnique");
  failing.add("prospect.updateMany");
  await quiet(() => reply("a1", "<r1@lavagepro.ca>", R1));
  assert.equal(p1().salesStage, null);
  assert.equal(db._tables.slackNotification.length, 1);
  failing.clear();
  const slack = slackFetch();
  assert.equal((await processSlackQueue(slack.deps)).sent, 1);
});

test("Slack échoue (mise en file ou envoi) : le Pipeline est quand même à jour", async () => {
  await reset();
  failing.add("slackNotification.create");
  await quiet(() => reply("a1", "<r1@lavagepro.ca>", R1));
  assert.equal(p1().status, "REPLIED");
  assert.equal(p1().salesStage, "POSITIVE_REPLY");
  assert.equal(p1().positiveReplyCampaignId, "c1");

  await reset();
  await reply("a1", "<r1@lavagepro.ca>", R1);
  const slack = slackFetch(500);
  const out = await quiet(() => processSlackQueue(slack.deps));
  assert.equal(out.failed, 1);
  assert.equal(p1().salesStage, "POSITIVE_REPLY");
});

test("réponse neutre ou négative : n'entre pas dans le Pipeline", async () => {
  await reset();
  await recordReplyClassification("a1", "p1", "Pas pour le moment", "ws", { messageId: "<n@x>" }, async () => ({ category: "negative" as const, confidence: 0.9, reason: "Pas intéressé" }));
  assert.equal(p1().salesStage, null);
  assert.equal(p1().positiveReplyAt, null);
});

run("Réponse positive → Pipeline");
