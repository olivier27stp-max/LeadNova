/**
 * Intégration (IMAP, Prisma et Slack simulés) : lecture de chaque boîte d'envoi,
 * rattachement à l'envoi exact, dédoublonnage par Message-ID, désabonnement, rebond asynchrone,
 * boîte en erreur — et réponse positive détectée → prospect déplacé → 1 seul appel Slack.
 * Run with: npx tsx tests/imap-poller.integration.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
import { pollImapForUpdates, type ImapFactory, type ImapLike, type FetchedEnvelope } from "../src/lib/imap-poller";
import { processSlackQueue } from "../src/lib/slack-notifications";
import { boxStats } from "../src/lib/sending-ramp-server";
import { guardrailReason } from "../src/lib/sending-ramp";
import { encrypt } from "../src/lib/crypto";

process.env.ENCRYPTION_KEY = "b".repeat(64);
process.env.APP_URL = "https://app.leadnova.test";
delete process.env.ANTHROPIC_API_KEY; // classement par mots-clés (déterministe)

const db = installFakePrisma();
const WEBHOOK = "https://hooks.slack.com/services/TX/BX/secretX0000";
const NOW = Date.now();
const ago = (h: number) => new Date(NOW - h * 3600_000);

interface FakeMsg {
  uid: number;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  from: string;
  subject: string;
  date: Date;
  contentType?: string;
  body: string;
}

function rawOf(m: FakeMsg): string {
  return [
    `From: ${m.from}`,
    `Subject: ${m.subject}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references ? [`References: ${m.references}`] : []),
    `Content-Type: ${m.contentType ?? "text/plain; charset=utf-8"}`,
    "",
    m.body,
  ].join("\r\n");
}

/** Boîtes IMAP simulées, indexées par utilisateur IMAP */
let inboxes: Record<string, FakeMsg[]> = {};
let connections: string[] = [];
let sourceFetches = 0;

const factory: ImapFactory = (box) => {
  const client: ImapLike = {
    async connect() {
      connections.push(box.user);
      if (box.user === "brise@lumegestion.com") throw new Error("Invalid credentials (Failure)");
    },
    async getMailboxLock() {
      return { release() {} };
    },
    async *fetch(range: unknown): AsyncIterable<FetchedEnvelope> {
      const since = (range as { since: Date }).since;
      for (const m of inboxes[box.user] ?? []) {
        if (m.date < since) continue;
        const headers = [
          ...(m.references ? [`References: ${m.references}`] : []),
          `Content-Type: ${m.contentType ?? "text/plain"}`,
        ].join("\r\n");
        yield {
          uid: m.uid,
          envelope: { messageId: m.messageId, inReplyTo: m.inReplyTo, subject: m.subject, date: m.date, from: [{ address: m.from }] },
          headers: Buffer.from(headers),
        };
      }
    },
    async fetchOne(uid: string) {
      sourceFetches++;
      const m = (inboxes[box.user] ?? []).find((x) => String(x.uid) === uid);
      return m ? { source: Buffer.from(rawOf(m)) } : false;
    },
    async logout() {},
  };
  return client;
};

function seed() {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  const T = db._tables;
  T.appSettings = [{
    id: "s1",
    workspaceId: "ws",
    data: {
      company: { name: "Lume", email: "Admin@lumecrm.net", address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" },
      // Boîte principale (Paramètres → Courriel) : ne doit plus être lue
      email: { smtpHost: "smtp.gmail.com", smtpUser: "admin@lumecrm.net", smtpPass: encrypt("x") },
      slack: { enabled: true, webhookUrl: encrypt(WEBHOOK), threshold: 0.7 },
    },
  }];
  const acc = (id: string, email: string, extra: Record<string, unknown> = {}) => ({
    id, workspaceId: "ws", email, domain: email.split("@")[1], smtpHost: "smtp.gmail.com", smtpPort: 587, smtpUser: email,
    smtpPass: encrypt("app-password"), imapHost: null, imapPort: 993, imapUser: null, imapPass: null,
    status: "ACTIVE", sortOrder: 0, bounceCount: 0, lastError: null, ...extra,
  });
  T.emailAccount = [
    acc("boxA", "olivier@essayerlume.com"),
    acc("boxB", "olivier@logiciellume.com", { status: "WARMING" }),
    acc("boxC", "brise@lumegestion.com"),
    acc("boxOff", "pause@lumegestion.com", { status: "PAUSED" }),
  ];
  T.prospect = [
    { id: "p1", workspaceId: "ws", companyName: "Gestion JT", ownerName: "Jean Tremblay", email: "jean@gestionjt.ca", status: "CONTACTED", salesStage: null },
    { id: "p2", workspaceId: "ws", companyName: "Immeubles Roy", ownerName: null, email: "info@roy.ca", status: "CONTACTED", salesStage: null },
    { id: "p3", workspaceId: "ws", companyName: "Multi X", ownerName: null, email: "marc@x-gestion.ca", status: "CONTACTED", salesStage: null },
  ];
  T.campaign = [
    { id: "c1", workspaceId: "ws", name: "Gestionnaires Montréal" },
    { id: "c2", workspaceId: "ws", name: "Relance Laval" },
  ];
  const act = (id: string, prospectId: string, campaignId: string, emailAccountId: string, messageId: string | null, h: number) => ({
    id, prospectId, campaignId, emailAccountId, messageId, sentAt: ago(h), replyReceived: false, bounce: false, unsubscribed: false,
  });
  T.emailActivity = [
    act("a1", "p1", "c1", "boxA", "<lume.1@essayerlume.com>", 72),
    act("a2", "p1", "c2", "boxB", "<lume.2@logiciellume.com>", 48),
    act("a3", "p2", "c1", "boxA", "<lume.3@essayerlume.com>", 60),
    act("a4", "p3", "c1", "boxB", "<lume.4@logiciellume.com>", 50),
  ];
  T.funnelStage = [];

  const positive: FakeMsg = {
    uid: 11, messageId: "<CAJ-reponse-jean@mail.gmail.com>", inReplyTo: "<lume.1@essayerlume.com>", references: "<lume.1@essayerlume.com>",
    from: "jean@gestionjt.ca", subject: "Re: Lume", date: ago(2),
    body: "Oui, appelez-moi demain matin.\n\nLe 23 nov. 2026, Olivier <olivier@essayerlume.com> a écrit :\n> Bonjour Jean, non merci si pas intéressé",
  };
  inboxes = {
    "olivier@essayerlume.com": [
      positive,
      { uid: 12, messageId: "<warmup-1@logiciellume.com>", from: "olivier@logiciellume.com", subject: "Re: suivi", date: ago(3), body: "Got it, thanks" },
      {
        uid: 13, messageId: "<dsn-99@google.com>", from: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)", date: ago(4),
        contentType: "multipart/report; report-type=delivery-status",
        body: "Address not found\n\nFinal-Recipient: rfc822; info@roy.ca\nAction: failed\nStatus: 5.1.1\n\nMessage-ID: <lume.3@essayerlume.com>",
      },
      { uid: 14, messageId: "<infolettre@quelquun.com>", from: "news@quelquun.com", subject: "Infolettre", date: ago(5), body: "Promo" },
    ],
    "olivier@logiciellume.com": [
      // La même réponse vue une deuxième fois (copie) : ne doit pas être traitée deux fois
      { ...positive, uid: 21 },
      { uid: 22, messageId: "<desabo-marc@x-gestion.ca>", inReplyTo: "<lume.4@logiciellume.com>", from: "marc@x-gestion.ca", subject: "Re: Lume", date: ago(1), body: "Désabonnez-moi de votre liste svp.\n\nMarc" },
    ],
    "admin@lumecrm.net": [{ ...positive, uid: 31 }],
  };
  connections = [];
  sourceFetches = 0;
}

function slackFetch() {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, deps: { fetchImpl, sleep: async () => {} } };
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const [log, err] = [console.log, console.error];
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

test("lit chaque boîte ACTIVE/WARMING (identifiants SMTP réutilisés), jamais la boîte principale ni une boîte en pause", async () => {
  seed();
  const r = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.deepEqual(connections.sort(), ["brise@lumegestion.com", "olivier@essayerlume.com", "olivier@logiciellume.com"]);
  assert.equal(connections.includes("admin@lumecrm.net"), false);
  assert.equal(r.mailboxes, 3);
});

test("réponse positive → envoi exact (a1, campagne c1) seulement, prospect déplacé, 1 seul appel Slack", async () => {
  seed();
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  const acts = db._tables.emailActivity;
  assert.equal(acts.find((a) => a.id === "a1")!.replyReceived, true);
  assert.equal(acts.find((a) => a.id === "a2")!.replyReceived, false, "l'autre envoi (campagne c2) n'est pas touché");
  assert.equal(acts.find((a) => a.id === "a1")!.replySentiment, "positive");
  const p1 = db._tables.prospect.find((p) => p.id === "p1")!;
  assert.equal(p1.salesStage, "POSITIVE_REPLY");
  assert.equal(p1.status, "REPLIED");

  // La réponse vue dans 2 boîtes n'est enregistrée qu'une fois
  const inbound = db._tables.inboundMessage.filter((m) => m.messageId === "caj-reponse-jean@mail.gmail.com");
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].matchedBy, "message-id");

  const slack = slackFetch();
  await quiet(() => processSlackQueue(slack.deps));
  const positives = slack.calls.filter((b) => b.includes("Réponse positive"));
  assert.equal(positives.length, 1);
  for (const s of ["Gestion JT", "Gestionnaires Montréal", "olivier@essayerlume.com", "Oui, appelez-moi demain matin."]) {
    assert.ok(positives[0].includes(s), `manque : ${s}`);
  }
  assert.equal(positives[0].includes("non merci"), false, "le texte cité n'est pas classé ni envoyé");
});

test("deuxième passage : rien de retraité, aucune nouvelle notification", async () => {
  seed();
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  await quiet(() => processSlackQueue(slackFetch().deps));
  const before = { inbound: db._tables.inboundMessage.length, fetches: sourceFetches };
  const r2 = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(r2.replies, 0);
  assert.equal(r2.bounces, 0);
  assert.equal(db._tables.inboundMessage.length, before.inbound);
  assert.equal(sourceFetches, before.fetches, "les messages déjà traités ne sont pas retéléchargés");
  const slack = slackFetch();
  await quiet(() => processSlackQueue(slack.deps));
  assert.equal(slack.calls.length, 0);
});

test("« Désabonnez-moi de votre liste » → liste noire, désabonné, relances arrêtées", async () => {
  seed();
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  const a4 = db._tables.emailActivity.find((a) => a.id === "a4")!;
  assert.equal(a4.replySentiment, "unsubscribe");
  assert.equal(a4.unsubscribed, true);
  const p3 = db._tables.prospect.find((p) => p.id === "p3")!;
  assert.equal(p3.status, "NOT_INTERESTED");
  assert.equal(p3.lastReplySentiment, "unsubscribe");
  assert.ok(db._tables.blacklist.some((b) => b.email === "marc@x-gestion.ca" && b.reason === "unsubscribe_reply"));
});

test("rebond asynchrone définitif → envoi en rebond, BOUNCED, liste noire, compteur de la boîte", async () => {
  seed();
  const r = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(r.bounces, 1);
  assert.equal(db._tables.emailActivity.find((a) => a.id === "a3")!.bounce, true);
  const p2 = db._tables.prospect.find((p) => p.id === "p2")!;
  assert.equal(p2.status, "BOUNCED");
  assert.equal(p2.emailStatus, "invalid");
  assert.ok(db._tables.blacklist.some((b) => b.email === "info@roy.ca" && b.reason === "hard_bounce"));
  assert.equal(db._tables.emailAccount.find((a) => a.id === "boxA")!.bounceCount, 1);
});

test("préchauffage entre nos boîtes et infolettres : ignorés", async () => {
  seed();
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  const ids = db._tables.inboundMessage.map((m) => m.messageId);
  assert.equal(ids.includes("warmup-1@logiciellume.com"), false);
  assert.equal(ids.includes("infolettre@quelquun.com"), false);
});

test("boîte en erreur : les autres sont lues, l'erreur est notée sur la boîte (sans secret)", async () => {
  seed();
  const r = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /brise@lumegestion\.com/);
  const boxC = db._tables.emailAccount.find((a) => a.id === "boxC")!;
  assert.match(String(boxC.lastError), /^IMAP : Invalid credentials/);
  assert.equal(String(boxC.lastError).includes("app-password"), false);
  assert.ok(db._tables.activityLog.some((l) => l.action === "imap_poll" && String(l.details).includes("brise@lumegestion.com")));
});

test("fenêtre de lecture : une réponse plus vieille que 3 jours n'est lue qu'au rattrapage (?days=30)", async () => {
  seed();
  inboxes["olivier@essayerlume.com"] = [{
    uid: 50, messageId: "<vieille@roy.ca>", inReplyTo: "<lume.3@essayerlume.com>", from: "info@roy.ca", subject: "Re: Lume", date: ago(24 * 5),
    body: "Combien ça coûte ?",
  }];
  db._tables.emailActivity.find((a) => a.id === "a3")!.sentAt = ago(24 * 6);
  inboxes["olivier@logiciellume.com"] = [];
  const normal = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(normal.replies, 0);
  const catchUp = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory, days: 30 }));
  assert.equal(catchUp.replies, 1);
});

test("sans boîte d'envoi : l'ancienne boîte principale reste lue (aucune régression)", async () => {
  seed();
  db._tables.emailAccount = [];
  inboxes["admin@lumecrm.net"] = [];
  await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.deepEqual(connections, ["admin@lumecrm.net"]);
});

test("plainte pour pourriel (ARF) → plainte enregistrée, liste noire, compte dans le garde-fou, pas comme un rebond", async () => {
  seed();
  inboxes["olivier@essayerlume.com"].push({
    uid: 15, messageId: "<arf-1@fbl.example.net>", from: "fbl@fbl.example.net", subject: "Abuse report", date: ago(1),
    contentType: "multipart/report; report-type=feedback-report",
    body: "This is an email abuse report\n\nFeedback-Type: abuse\nUser-Agent: FBL/1.0\n\nFrom: olivier@essayerlume.com\nTo: jean@gestionjt.ca\nMessage-ID: <lume.1@essayerlume.com>",
  });
  const r = await quiet(() => pollImapForUpdates("ws", { imapFactory: factory }));
  assert.equal(r.bounces, 1, "seul le vrai rebond compte comme rebond");
  const c = db._tables.inboundMessage.find((m) => m.kind === "complaint")!;
  assert.ok(c, "plainte enregistrée");
  assert.equal(c.emailAccountId, "boxA");
  const a1 = db._tables.emailActivity.find((a) => a.id === "a1")!;
  assert.equal(a1.unsubscribed, true);
  assert.equal(a1.unsubscribeSource, "complaint");
  assert.equal(a1.bounce, false);
  assert.ok(db._tables.blacklist.some((b) => b.email === "jean@gestionjt.ca" && b.reason === "spam_complaint"));
  const stats = await boxStats("boxA");
  assert.equal(stats.complaints, 1);
  assert.equal(stats.linkUnsubscribes, 0, "une plainte n'est pas un désabonnement par lien");
  assert.match(String(guardrailReason(stats)), /plainte/);
});

run("IMAP : détection par boîte d'envoi");
