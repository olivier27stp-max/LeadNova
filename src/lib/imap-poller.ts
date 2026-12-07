import { ImapFlow } from "imapflow";
import { recordReplyClassification } from "@/lib/reply-classifier";
import { prisma } from "./db";
import { logActivity } from "./activity";
import { decrypt, isEncrypted } from "./crypto";
import {
  headerValue,
  isBounceMessage,
  isComplaintReport,
  matchBounce,
  matchReply,
  normalizeMessageId,
  parseBounce,
  parseMessageIdList,
  type SendRef,
} from "./inbound-mail";

// Détection des réponses et des rebonds : lit l'IMAP de CHAQUE boîte d'envoi (ACTIVE ou WARMING).
// Les réponses arrivent dans la boîte qui a envoyé (Reply-To = cette boîte). La boîte de
// Paramètres → Courriel n'est plus lue que pour un espace de travail sans boîte d'envoi.
// Chaque message entrant est traité une seule fois (table inbound_messages, clé Message-ID).

// ─── Configuration IMAP ──────────────────────────────────

const SMTP_TO_IMAP: Record<string, { host: string; port: number }> = {
  "smtp.gmail.com": { host: "imap.gmail.com", port: 993 },
  "smtp.office365.com": { host: "outlook.office365.com", port: 993 },
  "smtp.outlook.com": { host: "outlook.office365.com", port: 993 },
  "smtp.mail.yahoo.com": { host: "imap.mail.yahoo.com", port: 993 },
  "smtp.zoho.com": { host: "imap.zoho.com", port: 993 },
};

function imapHostFor(smtpHost: string): { host: string; port: number } {
  const mapped = SMTP_TO_IMAP[smtpHost.toLowerCase()];
  return mapped ?? { host: smtpHost.replace(/^smtp\./i, "imap."), port: 993 };
}

function plain(secret: string | null | undefined): string {
  if (!secret) return "";
  return isEncrypted(secret) ? decrypt(secret) : secret;
}

interface Mailbox {
  /** host|user : une même boîte IMAP peut servir plusieurs comptes d'envoi */
  key: string;
  label: string;
  host: string;
  port: number;
  user: string;
  pass: string;
  /** Comptes d'envoi servis par cette boîte ; null = boîte principale (tous les envois) */
  accountIds: string[] | null;
}

interface AccountRow {
  id: string;
  email: string;
  smtpHost: string;
  smtpUser: string;
  smtpPass: string;
  imapHost: string | null;
  imapPort: number | null;
  imapUser: string | null;
  imapPass: string | null;
}

/** IMAP d'une boîte d'envoi : champs IMAP, sinon déduits du SMTP (Google Workspace : mêmes identifiants). */
export function accountMailboxConfig(a: AccountRow): Omit<Mailbox, "key" | "accountIds"> {
  const fallback = imapHostFor(a.smtpHost || "");
  return {
    label: a.email,
    host: a.imapHost?.trim() || fallback.host,
    port: a.imapPort || fallback.port,
    user: a.imapUser?.trim() || a.smtpUser || a.email,
    pass: plain(a.imapPass) || plain(a.smtpPass),
  };
}

function buildMailboxes(accounts: AccountRow[]): Mailbox[] {
  const byKey = new Map<string, Mailbox>();
  for (const a of accounts) {
    const cfg = accountMailboxConfig(a);
    const key = `${cfg.host.toLowerCase()}|${cfg.user.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) existing.accountIds!.push(a.id);
    else byKey.set(key, { ...cfg, key, accountIds: [a.id] });
  }
  return [...byKey.values()];
}

// ─── Client IMAP (remplaçable dans les tests) ────────────

export interface FetchedEnvelope {
  uid: number;
  envelope?: {
    messageId?: string;
    inReplyTo?: string;
    subject?: string;
    date?: Date;
    from?: Array<{ address?: string }>;
  };
  headers?: Buffer;
}

export interface ImapLike {
  connect(): Promise<unknown>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  fetch(range: unknown, query: unknown): AsyncIterable<FetchedEnvelope>;
  fetchOne(seq: string, query: unknown, opts: unknown): Promise<unknown>;
  logout(): Promise<unknown>;
}

export type ImapFactory = (box: { host: string; port: number; user: string; pass: string }) => ImapLike;

const defaultFactory: ImapFactory = (box) =>
  new ImapFlow({
    host: box.host,
    port: box.port,
    secure: box.port === 993,
    auth: { user: box.user, pass: box.pass },
    logger: false,
  }) as unknown as ImapLike;

// ─── Passage IMAP d'un espace de travail ─────────────────

export interface PollResult {
  replies: number;
  bounces: number;
  opens: number;
  errors: string[];
  mailboxes: number;
}

export interface PollOptions {
  /** Jours de courriels entrants à relire (défaut 3 ; 30 pour un rattrapage ponctuel) */
  days?: number;
  imapFactory?: ImapFactory;
}

const SEND_WINDOW_DAYS = 30;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

async function recordInbound(row: {
  workspaceId: string;
  messageId: string;
  emailAccountId: string | null;
  kind: string;
  activityId?: string | null;
  matchedBy?: string | null;
  receivedAt?: Date | null;
}): Promise<boolean> {
  try {
    await prisma.inboundMessage.create({ data: row });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false; // déjà traité (autre boîte ou passage précédent)
    throw err;
  }
}

async function addToLegacyFunnel(workspaceId: string, prospectId: string) {
  try {
    const defaultStage = await prisma.funnelStage.findFirst({ where: { workspaceId, isDefault: true } });
    if (!defaultStage) return;
    const existingFp = await prisma.funnelProspect.findUnique({ where: { prospectId } });
    if (existingFp) {
      await prisma.funnelProspect.update({ where: { id: existingFp.id }, data: { stageId: defaultStage.id, sortOrder: 0 } });
    } else {
      await prisma.funnelProspect.create({ data: { stageId: defaultStage.id, prospectId, sortOrder: 0 } });
    }
  } catch (funnelErr) {
    console.error("[imap] Failed to add prospect to funnel:", funnelErr);
  }
}

export async function pollImapForUpdates(workspaceId: string, opts: PollOptions = {}): Promise<PollResult> {
  const result: PollResult = { replies: 0, bounces: 0, opens: 0, errors: [], mailboxes: 0 };
  const factory = opts.imapFactory ?? defaultFactory;
  const days = Math.min(Math.max(opts.days ?? 3, 1), SEND_WINDOW_DAYS);

  const settingsRow = await prisma.appSettings.findUnique({ where: { workspaceId } });
  const data = (settingsRow?.data as Record<string, unknown>) || {};
  const emailSettings = (data.email || {}) as Record<string, string>;
  const company = (data.company || {}) as Record<string, string>;

  const accounts = (await prisma.emailAccount.findMany({
    where: { workspaceId, status: { in: ["ACTIVE", "WARMING"] } },
    orderBy: { sortOrder: "asc" },
  })) as unknown as AccountRow[];

  let mailboxes: Mailbox[];
  if (accounts.length > 0) {
    mailboxes = buildMailboxes(accounts);
  } else {
    // Aucun compte d'envoi : ancienne boîte unique de Paramètres → Courriel
    if (emailSettings.provider === "gmail_oauth" || (!emailSettings.smtpHost && !emailSettings.imapHost)) return result;
    const fb = imapHostFor(emailSettings.smtpHost || "");
    const user = emailSettings.smtpUser || "";
    const pass = plain(emailSettings.smtpPass);
    if (!user || !pass) return { ...result, errors: ["IMAP credentials missing"] };
    const host = emailSettings.imapHost || fb.host;
    mailboxes = [{ key: `${host}|${user}`, label: user, host, port: parseInt(emailSettings.imapPort || String(fb.port), 10), user, pass, accountIds: null }];
  }
  result.mailboxes = mailboxes.length;

  // Nos propres adresses (préchauffage entre boîtes, copies internes) : jamais des réponses de prospects
  const own = new Set(
    [...accounts.map((a) => a.email), emailSettings.smtpUser, emailSettings.senderEmail, company.email]
      .filter((x): x is string => !!x)
      .map((x) => x.toLowerCase())
  );

  // Envois des 30 derniers jours de cet espace de travail
  const since = new Date(Date.now() - SEND_WINDOW_DAYS * 86_400_000);
  const rows = await prisma.emailActivity.findMany({
    where: { sentAt: { gte: since }, prospect: { workspaceId } },
    select: { id: true, prospectId: true, campaignId: true, emailAccountId: true, messageId: true, sentAt: true, prospect: { select: { email: true } } },
  });
  const sends: SendRef[] = rows.map((r) => ({
    id: r.id,
    prospectId: r.prospectId,
    campaignId: r.campaignId,
    emailAccountId: r.emailAccountId,
    messageId: r.messageId,
    sentAt: r.sentAt,
    prospectEmail: r.prospect?.email ?? null,
  }));

  // Messages déjà traités (toutes boîtes) : on ne les retélécharge pas
  const seenRows = await prisma.inboundMessage.findMany({
    where: { workspaceId, createdAt: { gte: new Date(Date.now() - (SEND_WINDOW_DAYS + 5) * 86_400_000) } },
    select: { messageId: true },
  });
  const seen = new Set(seenRows.map((r) => r.messageId));

  const inboxSince = new Date(Date.now() - days * 86_400_000);
  const perBox: string[] = [];

  for (const box of mailboxes) {
    let boxReplies = 0;
    let boxBounces = 0;
    const client = factory(box);
    try {
      await client.connect();
      const lock = await client.getMailboxLock("INBOX");
      const replies: Array<{ uid: number; mid: string; send: SendRef; matchedBy: string; subject: string; from: string; date: Date }> = [];
      const bounces: Array<{ uid: number; mid: string; date: Date; complaint?: boolean }> = [];
      try {
        // ── Passe 1 : enveloppes seulement ──
        for await (const msg of client.fetch({ since: inboxSince }, { envelope: true, uid: true, headers: ["references", "content-type"] })) {
          const env = msg.envelope;
          if (!env) continue;
          const date = env.date || new Date();
          if (date < inboxSince) continue;
          const mid = normalizeMessageId(env.messageId) ?? `uid:${box.key}:${msg.uid}`;
          if (seen.has(mid)) continue;
          const from = env.from?.[0]?.address?.toLowerCase() || "";
          if (!from || own.has(from)) continue;
          const subject = env.subject || "";
          const rawHeaders = msg.headers ? msg.headers.toString() : "";

          // Plainte pour pourriel (ARF) : traitée avec les rebonds, mais comptée à part (garde-fou des paliers)
          if (isComplaintReport(headerValue(rawHeaders, "Content-Type"))) {
            bounces.push({ uid: msg.uid, mid, date, complaint: true });
            continue;
          }
          if (isBounceMessage(from, subject, headerValue(rawHeaders, "Content-Type"))) {
            bounces.push({ uid: msg.uid, mid, date });
            continue;
          }
          const match = matchReply(
            { inReplyTo: env.inReplyTo, references: parseMessageIdList(headerValue(rawHeaders, "References")), from, date, accountIds: box.accountIds },
            sends
          );
          if (match) replies.push({ uid: msg.uid, mid, send: match.send, matchedBy: match.matchedBy, subject, from, date });
        }

        // ── Passe 2 : réponses → envoi exact, puis classement (positive, désabonnement…) ──
        for (const r of replies) {
          try {
            if (seen.has(r.mid)) continue;
            // Source d'abord : si le téléchargement échoue, le message sera repris au prochain passage
            const fetched = await client.fetchOne(String(r.uid), { source: true }, { uid: true });
            const rawSource = fetched ? (fetched as { source?: Buffer }).source : undefined;
            const isNew = await recordInbound({
              workspaceId,
              messageId: r.mid,
              emailAccountId: r.send.emailAccountId,
              kind: "reply",
              activityId: r.send.id,
              matchedBy: r.matchedBy,
              receivedAt: r.date,
            });
            seen.add(r.mid);
            if (!isNew) continue;
            await prisma.emailActivity.update({ where: { id: r.send.id }, data: { replyReceived: true } });
            await prisma.prospect.updateMany({
              where: { id: r.send.prospectId, status: { notIn: ["REPLIED", "QUALIFIED"] } },
              data: { status: "REPLIED" },
            });
            await addToLegacyFunnel(workspaceId, r.send.prospectId);
            await recordReplyClassification(r.send.id, r.send.prospectId, rawSource ? rawSource.toString() : "", workspaceId, {
              messageId: r.mid,
              subject: r.subject,
              from: r.from,
              receivedAt: r.date,
            });
            boxReplies++;
          } catch (err) {
            console.error(`[imap] réponse ${box.label} :`, err instanceof Error ? err.message : err);
          }
        }

        // ── Passe 3 : rebonds asynchrones ──
        for (const b of bounces) {
          try {
            if (seen.has(b.mid)) continue;
            const fetched = await client.fetchOne(String(b.uid), { source: true }, { uid: true });
            const raw = fetched ? (fetched as { source?: Buffer }).source?.toString() ?? "" : "";
            const info = parseBounce(raw);
            const send = matchBounce(info, sends, box.accountIds, raw.toLowerCase());
            if (b.complaint) {
              const isNewComplaint = await recordInbound({
                workspaceId,
                messageId: b.mid,
                emailAccountId: send?.emailAccountId ?? box.accountIds?.[0] ?? null,
                kind: "complaint",
                activityId: send?.id ?? null,
                matchedBy: send ? (info.originalMessageId ? "message-id" : "sender") : null,
                receivedAt: b.date,
              });
              seen.add(b.mid);
              if (!isNewComplaint || !send) continue;
              // Plus jamais de courriel à ce destinataire (et plus de relances)
              await prisma.emailActivity.update({ where: { id: send.id }, data: { unsubscribed: true, unsubscribeSource: "complaint", unsubscribedAt: b.date } });
              const cEmail = send.prospectEmail?.toLowerCase();
              if (cEmail) {
                await prisma.blacklist.upsert({
                  where: { workspaceId_email: { workspaceId, email: cEmail } },
                  update: { reason: "spam_complaint" },
                  create: { email: cEmail, reason: "spam_complaint", workspaceId },
                });
              }
              continue;
            }
            const isNew = await recordInbound({
              workspaceId,
              messageId: b.mid,
              emailAccountId: send?.emailAccountId ?? box.accountIds?.[0] ?? null,
              kind: send ? (info.hard ? "bounce" : "soft_bounce") : "unmatched",
              activityId: send?.id ?? null,
              matchedBy: send ? (info.originalMessageId ? "message-id" : "sender") : null,
              receivedAt: b.date,
            });
            seen.add(b.mid);
            if (!isNew || !send || !info.hard) continue;
            await prisma.emailActivity.update({ where: { id: send.id }, data: { bounce: true, bouncedAt: b.date } });
            await prisma.prospect.updateMany({
              where: { id: send.prospectId, status: { notIn: ["REPLIED", "QUALIFIED"] } },
              data: { status: "BOUNCED", emailStatus: "invalid" },
            });
            const email = send.prospectEmail?.toLowerCase();
            if (email) {
              await prisma.blacklist.upsert({
                where: { workspaceId_email: { workspaceId, email } },
                update: { reason: "hard_bounce" },
                create: { email, reason: "hard_bounce", workspaceId },
              });
            }
            if (send.emailAccountId) {
              await prisma.emailAccount.update({ where: { id: send.emailAccountId }, data: { bounceCount: { increment: 1 } } });
            }
            boxBounces++;
          } catch (err) {
            console.error(`[imap] rebond ${box.label} :`, err instanceof Error ? err.message : err);
          }
        }
      } finally {
        lock.release();
      }
      await client.logout();
      // Connexion réussie : on efface une ancienne erreur IMAP
      if (box.accountIds) {
        await prisma.emailAccount.updateMany({ where: { id: { in: box.accountIds }, lastError: { startsWith: "IMAP" } }, data: { lastError: null } });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "erreur IMAP";
      result.errors.push(`${box.label} : ${msg}`);
      try { await client.logout(); } catch { /* ignore */ }
      if (box.accountIds) {
        await prisma.emailAccount.updateMany({ where: { id: { in: box.accountIds } }, data: { lastError: `IMAP : ${msg}`.slice(0, 300) } });
      }
    }
    result.replies += boxReplies;
    result.bounces += boxBounces;
    if (boxReplies || boxBounces) perBox.push(`${box.label} : ${boxReplies} réponse(s), ${boxBounces} rebond(s)`);
  }

  if (result.replies > 0 || result.bounces > 0 || result.errors.length > 0) {
    console.log(`[imap-poller] ${result.replies} réponse(s), ${result.bounces} rebond(s), ${result.errors.length} boîte(s) en erreur`);
    await logActivity({
      action: "imap_poll",
      type: result.errors.length ? "warning" : "success",
      title: "Détection email IMAP",
      details: [`${result.replies} réponse(s), ${result.bounces} rebond(s)`, ...perBox, ...result.errors.map((e) => `Erreur — ${e}`)].join("\n"),
      workspaceId,
    });
  }
  return result;
}

// ─── Tous les espaces de travail ─────────────────────────

const globalPoll = globalThis as unknown as { _imapPollRunning?: boolean };

/** Lit les boîtes de tous les espaces de travail. Un seul passage à la fois (pas de chevauchement). */
export async function pollAllInboxes(opts: PollOptions = {}): Promise<{ replies: number; bounces: number; errors: string[]; skipped?: boolean }> {
  if (globalPoll._imapPollRunning) return { replies: 0, bounces: 0, errors: [], skipped: true };
  globalPoll._imapPollRunning = true;
  const out = { replies: 0, bounces: 0, errors: [] as string[] };
  try {
    const ids = new Set<string>();
    const accs = await prisma.emailAccount.findMany({ where: { status: { in: ["ACTIVE", "WARMING"] } }, select: { workspaceId: true } });
    for (const a of accs) ids.add(a.workspaceId);
    const settings = await prisma.appSettings.findMany({ where: { workspaceId: { not: null } }, select: { workspaceId: true, data: true } });
    for (const s of settings) {
      const email = ((s.data as Record<string, unknown>)?.email || {}) as Record<string, string>;
      if (s.workspaceId && email.provider !== "gmail_oauth" && (email.smtpHost || email.imapHost)) ids.add(s.workspaceId);
    }
    for (const workspaceId of ids) {
      try {
        const r = await pollImapForUpdates(workspaceId, opts);
        out.replies += r.replies;
        out.bounces += r.bounces;
        out.errors.push(...r.errors);
      } catch (err) {
        out.errors.push(`${workspaceId}: ${err instanceof Error ? err.message : "erreur"}`);
      }
    }
  } finally {
    globalPoll._imapPollRunning = false;
  }
  return out;
}
