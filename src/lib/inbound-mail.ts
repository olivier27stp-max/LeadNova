// Courriels entrants : en-têtes (Message-ID, In-Reply-To, References), rattachement d'une réponse
// au bon envoi, et analyse des rebonds (DSN). Module pur : testé dans tests/inbound-mail.test.ts.

import { randomBytes } from "crypto";

// ─── Message-ID ──────────────────────────────────────────

/** Message-ID posé à l'envoi : <lume.<aléa>@domaine-de-la-boîte> */
export function generateMessageId(fromEmail: string): string {
  const domain = fromEmail.split("@")[1]?.trim().toLowerCase() || "leadnova.local";
  return `<lume.${Date.now().toString(36)}.${randomBytes(9).toString("hex")}@${domain}>`;
}

/** Forme comparable : sans chevrons ni espaces, en minuscules. */
export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const m = id.trim().match(/^<?([^<>\s]+)>?$/);
  return m ? m[1].toLowerCase() : null;
}

/** Liste des Message-ID d'un en-tête References / In-Reply-To (« <a@x> <b@y> »), dans l'ordre. */
export function parseMessageIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  const ids = value.match(/<[^<>\s]+>/g) ?? [];
  return ids.map((i) => normalizeMessageId(i)).filter((i): i is string => !!i);
}

/** Valeur d'un en-tête dans un bloc d'en-têtes brut (lignes repliées dépliées). */
export function headerValue(rawHeaders: string, name: string): string | null {
  const unfolded = rawHeaders.replace(/\r/g, "").replace(/\n[ \t]+/g, " ");
  const re = new RegExp(`^${name.replace(/-/g, "\\-")}:[ \\t]*(.*)$`, "im");
  return unfolded.match(re)?.[1]?.trim() ?? null;
}

// ─── Rattachement d'une réponse ──────────────────────────

const FREE_DOMAINS = /(^|\.)(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|aol|videotron|sympatico|bell|proton|protonmail)\./;

export interface SendRef {
  id: string;
  prospectId: string;
  campaignId: string | null;
  emailAccountId: string | null;
  messageId: string | null;
  sentAt: Date;
  prospectEmail: string | null;
}

export interface InboundRef {
  inReplyTo?: string | null;
  references?: string[];
  from: string;
  date: Date;
  /** Boîtes servies par la boîte IMAP lue (null = boîte principale : toutes) */
  accountIds: string[] | null;
}

export type MatchedBy = "message-id" | "sender" | "domain";

/**
 * Trouve l'envoi auquel répond le message :
 * 1) In-Reply-To puis References (du plus récent au plus ancien) = Message-ID d'un envoi ;
 * 2) sinon l'adresse exacte de l'expéditeur : envoi le plus récent depuis cette boîte, antérieur à la réponse ;
 * 3) sinon le même domaine (hors gmail, outlook…), seulement s'il ne correspond qu'à un prospect.
 */
export function matchReply(msg: InboundRef, sends: SendRef[]): { send: SendRef; matchedBy: MatchedBy } | null {
  const byId = new Map<string, SendRef>();
  for (const s of sends) {
    const id = normalizeMessageId(s.messageId);
    if (id) byId.set(id, s);
  }
  const candidates = [normalizeMessageId(msg.inReplyTo), ...[...(msg.references ?? [])].reverse()].filter((x): x is string => !!x);
  for (const id of candidates) {
    const s = byId.get(id);
    if (s) return { send: s, matchedBy: "message-id" };
  }

  const from = msg.from.trim().toLowerCase();
  const inBox = (s: SendRef) => msg.accountIds === null || (s.emailAccountId !== null && msg.accountIds.includes(s.emailAccountId));
  const before = (s: SendRef) => s.sentAt.getTime() <= msg.date.getTime() + 5 * 60_000; // tolérance d'horloge
  const latest = (list: SendRef[]) => list.sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())[0];

  const exact = sends.filter((s) => s.prospectEmail?.toLowerCase() === from && inBox(s) && before(s));
  if (exact.length) return { send: latest(exact), matchedBy: "sender" };

  const domain = from.split("@")[1];
  if (!domain || FREE_DOMAINS.test(domain)) return null;
  const sameDomain = sends.filter((s) => s.prospectEmail?.toLowerCase().split("@")[1] === domain && inBox(s) && before(s));
  if (sameDomain.length && new Set(sameDomain.map((s) => s.prospectId)).size === 1) {
    return { send: latest(sameDomain), matchedBy: "domain" };
  }
  return null;
}

// ─── Rebonds ─────────────────────────────────────────────

const BOUNCE_SENDERS = /mailer-daemon|postmaster|mail-daemon|mailerdaemon/i;
const BOUNCE_SUBJECTS =
  /delivery status notification|undeliverable|undelivered|returned mail|delivery fail|mail delivery failed|failure notice|non remis|non livré|échec de (la )?(livraison|remise)|delivery has failed|could not be delivered/i;

/** Plainte pour pourriel (ARF : multipart/report; report-type=feedback-report) — Yahoo, Microsoft… (Gmail n'en envoie pas). */
export function isComplaintReport(contentType?: string | null): boolean {
  return !!contentType && /multipart\/report/i.test(contentType) && /feedback-report/i.test(contentType);
}

export function isBounceMessage(from: string, subject: string, contentType?: string | null): boolean {
  if (contentType && /multipart\/report/i.test(contentType) && /delivery-status/i.test(contentType)) return true;
  return BOUNCE_SENDERS.test(from) || BOUNCE_SUBJECTS.test(subject);
}

export interface BounceInfo {
  /** true = échec définitif (5.x.x) ; false = temporaire (4.x.x, boîte pleine, retardé) */
  hard: boolean;
  originalMessageId: string | null;
  failedRecipients: string[];
}

const HARD_PHRASES =
  /user unknown|unknown user|no such user|does not exist|doesn't exist|address not found|adresse introuvable|recipient address rejected|mailbox unavailable|invalid recipient|account (has been )?disabled|n'existe pas|introuvable/i;
const SOFT_PHRASES = /mailbox (is )?full|over quota|quota exceeded|temporar|try again later|will retry|delayed|retardé|boîte pleine/i;

/** Analyse un rebond (source brute) : définitif ou temporaire, Message-ID d'origine, destinataires en échec. */
export function parseBounce(raw: string): BounceInfo {
  const text = raw.replace(/\r/g, "");
  const top = text.indexOf("\n\n");
  const rest = top >= 0 ? text.slice(top + 2) : text;

  const statuses = [...rest.matchAll(/^Status:\s*([245])\.\d{1,3}\.\d{1,3}/gim)].map((m) => m[1]);
  const actions = [...rest.matchAll(/^Action:\s*(\w+)/gim)].map((m) => m[1].toLowerCase());
  let hard: boolean;
  if (statuses.includes("5")) hard = true;
  else if (statuses.includes("4") || actions.includes("delayed")) hard = false;
  else if (actions.includes("failed")) hard = !SOFT_PHRASES.test(rest);
  else if (/\b55\d[ -]5\.\d\.\d\b|\b550\b/.test(rest) || HARD_PHRASES.test(rest)) hard = !SOFT_PHRASES.test(rest) || HARD_PHRASES.test(rest);
  else hard = false;

  // Message-ID du courriel d'origine : dans la partie « en-têtes du message renvoyé », jamais l'en-tête du rebond lui-même
  const orig = rest.match(/^(?:Original-)?Message-ID:\s*(<[^<>\s]+>)/im)?.[1] ?? null;

  const recipients = new Set<string>();
  const xfr = headerValue(text.slice(0, top >= 0 ? top : text.length), "X-Failed-Recipients");
  for (const r of (xfr ?? "").split(/[,\s]+/)) if (r.includes("@")) recipients.add(r.toLowerCase());
  for (const m of rest.matchAll(/^(?:Final|Original)-Recipient:\s*rfc822;\s*<?([^\s<>]+@[^\s<>]+)>?/gim)) recipients.add(m[1].toLowerCase());

  return { hard, originalMessageId: normalizeMessageId(orig), failedRecipients: [...recipients] };
}

/** Rattache un rebond à l'envoi : Message-ID d'origine, sinon destinataire en échec (envoi le plus récent de la boîte). */
export function matchBounce(b: BounceInfo, sends: SendRef[], accountIds: string[] | null, rawLower?: string): SendRef | null {
  if (b.originalMessageId) {
    const s = sends.find((x) => normalizeMessageId(x.messageId) === b.originalMessageId);
    if (s) return s;
  }
  const inBox = (s: SendRef) => accountIds === null || (s.emailAccountId !== null && accountIds.includes(s.emailAccountId));
  let emails = b.failedRecipients;
  if (!emails.length && rawLower) {
    // Dernier recours : une adresse de prospect envoyée depuis cette boîte apparaît dans le rebond
    emails = [...new Set(sends.filter(inBox).map((s) => s.prospectEmail?.toLowerCase()).filter((e): e is string => !!e && rawLower.includes(e)))];
    if (emails.length !== 1) return null;
  }
  const list = sends
    .filter((s) => inBox(s) && s.prospectEmail && emails.includes(s.prospectEmail.toLowerCase()))
    .sort((a, b2) => b2.sentAt.getTime() - a.sentAt.getTime());
  return list[0] ?? null;
}
