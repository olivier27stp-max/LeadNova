// Statistiques du tableau de bord (page d'accueil).
// Chaque indicateur est compté sur des événements datés — envoi (sentAt), réponse (repliedAt),
// rebond (bouncedAt), désabonnement (unsubscribedAt), changement d'étape (activity_logs « sales_stage ») —
// jamais sur le statut actuel du prospect : un prospect passé de « Contacté » à « Répondu » reste contacté.
// Chaque événement compte dans la période où il a eu lieu (heure de Montréal).
import { prisma } from "@/lib/db";
import { eventStage, stageRank, MEETING_BOOKED_RANK, PIPELINE_STAGES } from "@/lib/sales-stages";
import {
  type DashboardFilters,
  type PeriodRange,
  BOUNCE_ALERT_RATE,
  inPeriod,
  ratio,
  resolvePeriod,
} from "@/lib/dashboard-filters";

/** Une ligne email_activity (un courriel de campagne envoyé et ce qui lui est arrivé) */
export interface ActivityRow {
  id: string;
  prospectId: string;
  campaignId: string | null;
  emailAccountId: string | null;
  sentAt: Date;
  replyReceived: boolean;
  repliedAt: Date | null;
  replySentiment: string | null;
  bounce: boolean;
  bouncedAt: Date | null;
  unsubscribed: boolean;
  unsubscribedAt: Date | null;
  unsubscribeSource: string | null;
}

export interface MailboxStats {
  /** null = boîte supprimée ou inconnue */
  id: string | null;
  email: string;
  sent: number;
  bounces: number;
  bounceRate: number | null;
  bounceAlert: boolean;
  replies: number;
  positive: number;
}

export interface EmailMetrics {
  emailsSent: number;
  prospectsContacted: number;
  bounces: number;
  bounceRate: number | null;
  bounceAlert: boolean;
  replies: number;
  replyRate: number | null;
  positiveReplies: number;
  positiveRate: number | null;
  notInterested: number;
  linkUnsubscribes: number;
}

/**
 * Réponse écrite par une personne. Exclut les réponses automatiques (absence du bureau, accusés de réception),
 * les rebonds et les messages système. Une réponse pas encore classée compte comme humaine.
 */
export function isHumanReply(a: Pick<ActivityRow, "replyReceived" | "replySentiment">): boolean {
  return a.replyReceived && a.replySentiment !== "out_of_office" && a.replySentiment !== "bounce";
}

const ACTIVITY_SELECT = {
  id: true, prospectId: true, campaignId: true, emailAccountId: true, sentAt: true,
  replyReceived: true, repliedAt: true, replySentiment: true,
  bounce: true, bouncedAt: true, unsubscribed: true, unsubscribedAt: true, unsubscribeSource: true,
} as const;

/** Filtre Prisma d'une date facultative dans la période (exclut les dates vides) */
function nullableDateIn(r: PeriodRange) {
  return { not: null, ...(r.since ? { gte: r.since } : {}), ...(r.until ? { lt: r.until } : {}) };
}

/** Filtre Prisma { [champ]: date dans la période } d'une date obligatoire ; « Tout » = aucun filtre */
function dateIn<K extends string>(field: K, r: PeriodRange): { [P in K]?: { gte?: Date; lt?: Date } } {
  if (!r.since && !r.until) return {};
  return { [field]: { ...(r.since ? { gte: r.since } : {}), ...(r.until ? { lt: r.until } : {}) } } as { [P in K]?: { gte?: Date; lt?: Date } };
}

const distinct = (rows: { prospectId: string }[]) => new Set(rows.map((r) => r.prospectId)).size;

/**
 * Indicateurs courriel, calculés à partir des envois de la période et des événements (réponse, rebond,
 * désabonnement) de la période. Fonction pure : les dates sont revérifiées ici.
 */
export function computeEmailMetrics(
  sends: ActivityRow[],
  events: ActivityRow[],
  range: PeriodRange,
  accounts: { id: string; email: string }[] = []
): { metrics: EmailMetrics; mailboxes: MailboxStats[] } {
  const sent = sends.filter((a) => inPeriod(a.sentAt, range));
  const bounces = events.filter((a) => a.bounce && inPeriod(a.bouncedAt, range));
  const replies = events.filter((a) => isHumanReply(a) && inPeriod(a.repliedAt, range));
  const positive = replies.filter((a) => a.replySentiment === "positive");
  const negative = replies.filter((a) => a.replySentiment === "negative" || a.replySentiment === "unsubscribe");
  const linkUnsubs = events.filter((a) => a.unsubscribed && a.unsubscribeSource !== "reply" && inPeriod(a.unsubscribedAt, range));

  const contacted = distinct(sent);
  const bounceRate = ratio(bounces.length, sent.length);
  const metrics: EmailMetrics = {
    emailsSent: sent.length,
    prospectsContacted: contacted,
    bounces: bounces.length,
    bounceRate,
    bounceAlert: bounceRate !== null && bounceRate > BOUNCE_ALERT_RATE,
    replies: distinct(replies),
    replyRate: ratio(distinct(replies), contacted),
    positiveReplies: distinct(positive),
    positiveRate: ratio(distinct(positive), contacted),
    notInterested: distinct(negative),
    linkUnsubscribes: distinct(linkUnsubs),
  };

  // ── Par boîte d'envoi (mêmes filtres) ──
  const known = new Map(accounts.map((a) => [a.id, a.email]));
  const keyOf = (a: ActivityRow) => (a.emailAccountId && known.has(a.emailAccountId) ? a.emailAccountId : null);
  const keys = new Set<string | null>(accounts.map((a) => a.id));
  for (const a of [...sent, ...bounces, ...replies]) keys.add(keyOf(a));
  const mailboxes = [...keys].map((id): MailboxStats => {
    const mine = (rows: ActivityRow[]) => rows.filter((a) => keyOf(a) === id);
    const s = mine(sent).length;
    const b = mine(bounces).length;
    const rate = ratio(b, s);
    return {
      id,
      email: id ? known.get(id)! : "Boîte supprimée ou inconnue",
      sent: s,
      bounces: b,
      bounceRate: rate,
      bounceAlert: rate !== null && rate > BOUNCE_ALERT_RATE,
      replies: distinct(mine(replies)),
      positive: distinct(mine(positive)),
    };
  });
  mailboxes.sort((x, y) => y.sent - x.sent || x.email.localeCompare(y.email));
  return { metrics, mailboxes };
}

export interface DashboardStats {
  filters: DashboardFilters;
  range: { since: string | null; until: string | null };
  campaigns: { id: string; name: string; number: number }[];
  metrics: EmailMetrics & {
    newProspects: number;
    enrichedProspects: number;
    readyToSend: number;
    meetingsBooked: number;
    emailsPerMeeting: number | null;
  };
  mailboxes: MailboxStats[];
  recentProspects: { id: string; companyName: string; city: string | null; status: string; leadScore: number; dateDiscovered: Date }[];
  recentEmails: {
    id: string;
    emailSubject: string;
    sentAt: Date;
    replied: boolean;
    autoReply: boolean;
    bounce: boolean;
    prospect: { companyName: string };
  }[];
}

/** Charge et calcule tout le tableau de bord d'un espace de travail (requêtes séquentielles). */
export async function getDashboardStats(workspaceId: string, filters: DashboardFilters, now: Date = new Date()): Promise<DashboardStats> {
  const range = resolvePeriod(filters, now);

  const campaigns = await prisma.campaign.findMany({
    where: { workspaceId },
    select: { id: true, name: true, number: true },
    orderBy: { createdAt: "desc" },
  });
  // Campagnes choisies (celles qui n'existent plus sont ignorées) ; aucune = toutes
  const valid = new Set(campaigns.map((c) => c.id));
  const selected = filters.campaignIds.filter((id) => valid.has(id));
  const campaignIds = selected.length ? selected : campaigns.map((c) => c.id);
  const effective: DashboardFilters = { ...filters, campaignIds: selected };

  // ── Courriels de campagne : envois de la période, puis réponses / rebonds / désabonnements de la période ──
  const sends = (await prisma.emailActivity.findMany({
    where: { campaignId: { in: campaignIds }, ...dateIn("sentAt", range) },
    select: ACTIVITY_SELECT,
  })) as ActivityRow[];
  const events = (await prisma.emailActivity.findMany({
    where: {
      campaignId: { in: campaignIds },
      OR: [{ repliedAt: nullableDateIn(range) }, { bouncedAt: nullableDateIn(range) }, { unsubscribedAt: nullableDateIn(range) }],
    },
    select: ACTIVITY_SELECT,
  })) as ActivityRow[];
  const accounts = await prisma.emailAccount.findMany({
    where: { workspaceId },
    select: { id: true, email: true },
    orderBy: { sortOrder: "asc" },
  });
  const { metrics, mailboxes } = computeEmailMetrics(sends, events, range, accounts);

  // ── Prospects (découverte, enrichissement, prêts à envoyer) : inscrits dans les campagnes choisies ──
  const inSelectedCampaigns = selected.length ? { campaignContacts: { some: { campaignId: { in: selected } } } } : {};
  const newProspects = await prisma.prospect.count({
    where: { workspaceId, archivedAt: null, ...dateIn("dateDiscovered", range), ...inSelectedCampaigns },
  });
  const enrichedProspects = await prisma.prospect.count({
    where: { workspaceId, archivedAt: null, enrichedAt: nullableDateIn(range), ...inSelectedCampaigns },
  });
  const readyToSend = await countReadyToSend(workspaceId, inSelectedCampaigns);

  // ── Rendez-vous bookés : arrivés à « Setting call prévu » ou plus loin (historique daté du Pipeline) ──
  const meetingsBooked = await countMeetingsBooked(workspaceId, range, selected);

  // ── Listes récentes (mêmes filtres) ──
  const recentProspects = await prisma.prospect.findMany({
    where: { workspaceId, archivedAt: null, ...dateIn("dateDiscovered", range), ...inSelectedCampaigns },
    orderBy: { dateDiscovered: "desc" },
    take: 5,
    select: { id: true, companyName: true, city: true, status: true, leadScore: true, dateDiscovered: true },
  });
  const recent = await prisma.emailActivity.findMany({
    where: { campaignId: { in: campaignIds }, ...dateIn("sentAt", range) },
    orderBy: { sentAt: "desc" },
    take: 5,
    select: {
      id: true, emailSubject: true, sentAt: true, replyReceived: true, replySentiment: true, bounce: true,
      prospect: { select: { companyName: true } },
    },
  });

  return {
    filters: effective,
    range: { since: range.since?.toISOString() ?? null, until: range.until?.toISOString() ?? null },
    campaigns,
    metrics: {
      ...metrics,
      newProspects,
      enrichedProspects,
      readyToSend,
      meetingsBooked,
      emailsPerMeeting: ratio(metrics.emailsSent, meetingsBooked),
    },
    mailboxes,
    recentProspects: recentProspects.map((p) => ({ ...p, status: String(p.status) })),
    recentEmails: recent.map((e) => ({
      id: e.id,
      emailSubject: e.emailSubject,
      sentAt: e.sentAt,
      replied: isHumanReply(e),
      // Absence du bureau : replyReceived peut être faux (elle n'arrête pas les relances), seul le classement compte
      autoReply: e.replySentiment === "out_of_office",
      bounce: e.bounce,
      prospect: { companyName: e.prospect?.companyName ?? "" },
    })),
  };
}

/**
 * Prêts à envoyer (nombre actuel, sans période) : courriel fiable = trouvé (pas deviné) et vérifié « valide »
 * (vérificateur : format + domaine), jamais contacté, pas sur la liste noire (adresse ou domaine), non archivé.
 */
async function countReadyToSend(workspaceId: string, campaignScope: object): Promise<number> {
  const rows = await prisma.prospect.findMany({
    where: {
      workspaceId,
      archivedAt: null,
      email: { not: null },
      emailGuessed: false,
      emailStatus: "valid",
      status: { notIn: ["BOUNCED", "NOT_INTERESTED"] },
      emailActivities: { none: {} },
      ...campaignScope,
    },
    select: { email: true },
  });
  if (!rows.length) return 0;
  const blacklist = await prisma.blacklist.findMany({ where: { workspaceId }, select: { email: true, domain: true } });
  const emails = new Set(blacklist.map((b) => b.email?.toLowerCase()).filter(Boolean));
  const domains = new Set(blacklist.map((b) => b.domain?.toLowerCase()).filter(Boolean));
  return rows.filter((r) => {
    const e = (r.email ?? "").toLowerCase();
    return !emails.has(e) && !domains.has(e.split("@")[1] ?? "");
  }).length;
}

/**
 * Rendez-vous bookés dans la période : prospects distincts dont un changement d'étape daté arrive à
 * « Setting call prévu » ou plus loin. Même règle que la page Pipeline : « Tout » compte aussi les étapes
 * posées avant l'historique ; une campagne = prospects dans ses contacts ou ayant reçu un de ses courriels.
 */
async function countMeetingsBooked(workspaceId: string, range: PeriodRange, selected: string[]): Promise<number> {
  const logs = await prisma.activityLog.findMany({
    where: { workspaceId, action: "sales_stage", ...dateIn("createdAt", range) },
    select: { relatedEntityId: true, metadata: true, title: true },
  });
  const ids = new Set<string>();
  for (const l of logs) {
    if (l.relatedEntityId && stageRank(eventStage(l)) >= MEETING_BOOKED_RANK) ids.add(l.relatedEntityId);
  }
  if (!range.since && !range.until) {
    const booked = PIPELINE_STAGES.filter((s) => stageRank(s.key) >= MEETING_BOOKED_RANK).map((s) => s.key);
    const current = await prisma.prospect.findMany({
      where: { workspaceId, archivedAt: null, salesStage: { in: booked } },
      select: { id: true },
    });
    for (const p of current) ids.add(p.id);
  }
  if (!ids.size || !selected.length) return ids.size;
  const inCampaign = await prisma.prospect.findMany({
    where: {
      workspaceId,
      id: { in: [...ids] },
      OR: [
        { campaignContacts: { some: { campaignId: { in: selected } } } },
        { emailActivities: { some: { campaignId: { in: selected } } } },
      ],
    },
    select: { id: true },
  });
  return inCampaign.length;
}
