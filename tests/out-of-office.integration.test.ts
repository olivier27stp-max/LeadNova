/**
 * Absence du bureau (réponse automatique) : ce n'est pas une réponse. Le prospect reste « Contacté » et ses
 * relances continuent (elles s'arrêtent sur replyReceived). Une vraie réponse, elle, arrête toujours les relances,
 * et une absence reçue après une vraie réponse ne l'efface pas.
 * Run with: npx tsx tests/out-of-office.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { pollImapForUpdates, type ImapFactory, type ImapLike, type FetchedEnvelope } from "../src/lib/imap-poller";
import { recordReplyClassification } from "../src/lib/reply-classifier";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "c".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
delete process.env.ANTHROPIC_API_KEY; // classement par mots-clés (déterministe)

const db = installFakePrisma();
const T = db._tables;
const NOW = Date.now();
const ago = (h: number) => new Date(NOW - h * 3600_000);

interface FakeMsg { uid: number; messageId: string; inReplyTo: string; from: string; subject: string; date: Date; body: string }
let inbox: FakeMsg[] = [];

const factory: ImapFactory = () => {
  const client: ImapLike = {
    async connect() {},
    async getMailboxLock() {
      return { release() {} };
    },
    async *fetch(range: unknown): AsyncIterable<FetchedEnvelope> {
      const since = (range as { since: Date }).since;
      for (const m of inbox) {
        if (m.date < since) continue;
        yield {
          uid: m.uid,
          envelope: { messageId: m.messageId, inReplyTo: m.inReplyTo, subject: m.subject, date: m.date, from: [{ address: m.from }] },
          headers: Buffer.from(`References: ${m.inReplyTo}\r\nContent-Type: text/plain`),
        };
      }
    },
    async fetchOne(uid: string) {
      const m = inbox.find((x) => String(x.uid) === uid);
      if (!m) return false;
      const raw = [`From: ${m.from}`, `Subject: ${m.subject}`, `Message-ID: ${m.messageId}`, `In-Reply-To: ${m.inReplyTo}`, "Content-Type: text/plain; charset=utf-8", "", m.body].join("\r\n");
      return { source: Buffer.from(raw) };
    },
    async logout() {},
  };
  return client;
};

function seed(prospect: Record<string, unknown> = {}) {
  for (const k of Object.keys(T)) delete T[k];
  T.appSettings = [{ id: "s1", workspaceId: "ws", data: { company: { name: "Lume" } } }];
  T.emailAccount = [{
    id: "box", workspaceId: "ws", email: "olivier@essayerlume.com", domain: "essayerlume.com", smtpHost: "smtp.gmail.com", smtpPort: 587,
    smtpUser: "olivier@essayerlume.com", smtpPass: encrypt("x"), imapHost: null, imapPort: 993, imapUser: null, imapPass: null,
    status: "ACTIVE", sortOrder: 0, bounceCount: 0, lastError: null,
  }];
  T.prospect = [{ id: "p1", workspaceId: "ws", companyName: "Gestion JT", email: "jean@gestionjt.ca", status: "CONTACTED", salesStage: null, ...prospect }];
  T.campaign = [{ id: "c1", workspaceId: "ws", name: "Gestionnaires" }];
  T.emailActivity = [{
    id: "a1", prospectId: "p1", campaignId: "c1", emailAccountId: "box", messageId: "<lume.1@essayerlume.com>", sentAt: ago(30),
    replyReceived: false, bounce: false, unsubscribed: false, replySentiment: null,
  }];
  T.funnelStage = [];
  inbox = [];
}

const autoReply = (uid = 1, h = 2): FakeMsg => ({
  uid, messageId: `<auto-${uid}@gestionjt.ca>`, inReplyTo: "<lume.1@essayerlume.com>", from: "jean@gestionjt.ca",
  subject: "Réponse automatique : Lume", date: ago(h),
  body: "Bonjour, je suis présentement absent du bureau jusqu'au 5 janvier. Pour une urgence, écrivez à info@gestionjt.ca.",
});
const realReply = (uid = 2, h = 1): FakeMsg => ({
  uid, messageId: `<vraie-${uid}@gestionjt.ca>`, inReplyTo: "<lume.1@essayerlume.com>", from: "jean@gestionjt.ca",
  subject: "Re: Lume", date: ago(h), body: "Oui, appelez-moi demain matin.",
});

const quiet = async <R>(fn: () => Promise<R>): Promise<R> => {
  const [log, err] = [console.log, console.error];
  console.log = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = err; }
};
const a1 = () => T.emailActivity.find((a) => a.id === "a1")!;
const p1 = () => T.prospect.find((p) => p.id === "p1")!;
/** Même condition que les relances (process-scheduled-emails, /api/campaigns/[id]/follow-up) */
const followUpsStopped = () => T.emailActivity.filter((a) => a.prospectId === "p1").some((a) => a.replyReceived);

test("absence du bureau reçue (IMAP) : pas une réponse, prospect « Contacté », relances maintenues", async () => {
  seed();
  inbox = [autoReply()];
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(a1().replySentiment, "out_of_office");
  assert.equal(a1().replyReceived, false);
  assert.equal(p1().status, "CONTACTED");
  assert.equal(followUpsStopped(), false);
});

test("vraie réponse (IMAP) : « Répondu » et relances arrêtées, comme avant", async () => {
  seed();
  inbox = [realReply()];
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(a1().replyReceived, true);
  assert.equal(p1().status, "REPLIED");
  assert.equal(followUpsStopped(), true);
});

test("absence puis vraie réponse au même courriel : la vraie réponse arrête les relances", async () => {
  seed();
  inbox = [autoReply(1, 5), realReply(2, 1)];
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(a1().replySentiment, "positive");
  assert.equal(a1().replyReceived, true);
  assert.equal(p1().status, "REPLIED");
  assert.equal(followUpsStopped(), true);
});

test("vraie réponse puis absence au même courriel : l'absence n'efface rien", async () => {
  seed({ status: "REPLIED" });
  Object.assign(a1(), { replyReceived: true, replySentiment: "positive", repliedAt: ago(5) });
  const ooo = async () => ({ category: "out_of_office" as const, confidence: 0.9, reason: "Absent" });
  await quiet(() => recordReplyClassification("a1", "p1", "Je suis absent du bureau.", "ws", { receivedAt: ago(1) }, ooo));
  assert.equal(a1().replySentiment, "positive");
  assert.equal(a1().replyReceived, true);
  assert.equal(p1().status, "REPLIED");
  assert.equal(followUpsStopped(), true);
});

test("absence sur un courriel, vraie réponse sur un autre : le prospect reste « Répondu »", async () => {
  seed({ status: "REPLIED" });
  T.emailActivity.push({ id: "a2", prospectId: "p1", campaignId: "c1", emailAccountId: "box", sentAt: ago(10), replyReceived: true, replySentiment: "neutral", bounce: false, unsubscribed: false });
  Object.assign(a1(), { replyReceived: true }); // posé à la réception, avant le classement
  const ooo = async () => ({ category: "out_of_office" as const, confidence: 0.9, reason: "Absent" });
  await quiet(() => recordReplyClassification("a1", "p1", "Je suis absent du bureau.", "ws", { receivedAt: ago(1) }, ooo));
  assert.equal(a1().replyReceived, false);
  assert.equal(p1().status, "REPLIED");
});

test("une absence ne change jamais un autre statut que « Répondu » (payant, non intéressé)", async () => {
  for (const status of ["QUALIFIED", "NOT_INTERESTED"]) {
    seed({ status });
    Object.assign(a1(), { replyReceived: true });
    const ooo = async () => ({ category: "out_of_office" as const, confidence: 0.9, reason: "Absent" });
    await quiet(() => recordReplyClassification("a1", "p1", "Je suis absent du bureau.", "ws", { receivedAt: ago(1) }, ooo));
    assert.equal(p1().status, status);
  }
});

run("Absence du bureau");
