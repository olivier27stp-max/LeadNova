// Montée progressive — partie serveur : passage quotidien des paliers, garde-fous, capacité de l'espace de travail.
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { quebecDateString } from "@/lib/quebec-time";
import { effectiveProspectLimit } from "@/lib/prospect-limit";
import { enqueueGuardrailAlert } from "@/lib/slack-notifications";
import {
  RAMP_DAYS_PER_LEVEL,
  RAMP_MAX_LEVEL,
  countedDaysBetween,
  daysBetween,
  guardrailReason,
  isHolidayDate,
  tierLimit,
  type BoxStats,
  type HolidayPause,
} from "@/lib/sending-ramp";

/** Pause des Fêtes de l'espace de travail (Paramètres → Automatisation). */
export async function getHolidayPause(workspaceId: string): Promise<HolidayPause | null> {
  const row = await prisma.appSettings.findUnique({ where: { workspaceId }, select: { data: true } });
  const automation = ((row?.data as Record<string, unknown>)?.automation || {}) as Record<string, unknown>;
  return (automation.holidayPause as HolidayPause | undefined) ?? null;
}

/** Statistiques des 7 derniers jours d'une boîte (envois de campagne). */
export async function boxStats(accountId: string, now: Date = new Date()): Promise<BoxStats> {
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const sent = await prisma.emailActivity.count({ where: { emailAccountId: accountId, sentAt: { gte: since } } });
  const bounces = await prisma.emailActivity.count({ where: { emailAccountId: accountId, sentAt: { gte: since }, bounce: true } });
  // Seulement le lien de désabonnement / List-Unsubscribe en un clic ; les « non merci » ne comptent pas
  const linkUnsubscribes = await prisma.emailActivity.count({
    where: { emailAccountId: accountId, sentAt: { gte: since }, unsubscribed: true, unsubscribeSource: "link" },
  });
  const complaints = await prisma.inboundMessage.count({ where: { emailAccountId: accountId, kind: "complaint", createdAt: { gte: since } } });
  return { sent, bounces, linkUnsubscribes, complaints };
}

type RampAccount = {
  id: string; workspaceId: string; email: string; status: string;
  rampEnabled: boolean; rampLevel: number; rampDaysAtLevel: number; rampLastTickDate: string | null;
  rampStartedAt: Date | null; rampBlockedReason: string | null; rampLastDemotedAt: string | null;
};

/**
 * Passage quotidien d'une boîte (une fois par jour du Québec, idempotent) :
 *  - en pause, montée manuelle, pas encore de premier envoi ou pause des Fêtes → rien ne progresse ;
 *  - garde-fou déclenché → pas de montée, redescend d'un palier (au plus une fois par 7 jours), alerte Slack ;
 *  - sinon +1 jour ; après 7 jours au palier → palier suivant (plafond 20 / jour).
 */
export async function tickRamp(acc: RampAccount, holiday: HolidayPause | null, now: Date = new Date()): Promise<void> {
  const today = quebecDateString(now);
  if (acc.rampLastTickDate === today) return;

  const frozen = !acc.rampEnabled || !acc.rampStartedAt || acc.status === "PAUSED" || isHolidayDate(holiday, today);
  if (frozen) {
    await prisma.emailAccount.update({ where: { id: acc.id }, data: { rampLastTickDate: today } });
    acc.rampLastTickDate = today;
    return;
  }

  // Jours écoulés depuis le dernier passage (normalement 1 ; plus si le serveur était arrêté), sans les Fêtes
  const elapsed = acc.rampLastTickDate ? countedDaysBetween(acc.rampLastTickDate, today, holiday) : 1;
  const days = (acc.rampDaysAtLevel || 1) + Math.max(elapsed, 0);

  const stats = await boxStats(acc.id, now);
  const reason = guardrailReason(stats);
  const level = acc.rampLevel || 1;

  if (reason) {
    const canDemote = level > 1 && (!acc.rampLastDemotedAt || daysBetween(acc.rampLastDemotedAt, today) >= RAMP_DAYS_PER_LEVEL);
    const newLevel = canDemote ? level - 1 : level;
    const newlyBlocked = canDemote || acc.rampBlockedReason !== reason; // avant la mise à jour
    await prisma.emailAccount.update({
      where: { id: acc.id },
      data: {
        rampLevel: newLevel,
        rampDaysAtLevel: 1, // 7 jours propres avant de remonter
        rampBlockedReason: reason,
        rampLastTickDate: today,
        ...(canDemote ? { rampLastDemotedAt: today } : {}),
      },
    });
    Object.assign(acc, { rampLevel: newLevel, rampDaysAtLevel: 1, rampBlockedReason: reason, rampLastTickDate: today });
    if (newlyBlocked) {
      await enqueueGuardrailAlert({
        workspaceId: acc.workspaceId, accountId: acc.id, day: today, mailbox: acc.email, reason,
        fromLimit: tierLimit(level), toLimit: tierLimit(newLevel), demoted: canDemote,
      });
      await logActivity({
        action: "sending_guardrail",
        type: "warning",
        title: `Garde-fou d'envoi — ${acc.email}`,
        details: `${reason} ; palier ${tierLimit(level)} → ${tierLimit(newLevel)} / jour`,
        workspaceId: acc.workspaceId,
      });
    }
    return;
  }

  const promote = days > RAMP_DAYS_PER_LEVEL && level < RAMP_MAX_LEVEL;
  const data = promote
    ? { rampLevel: level + 1, rampDaysAtLevel: 1, rampBlockedReason: null, rampLastTickDate: today }
    : { rampDaysAtLevel: level >= RAMP_MAX_LEVEL ? Math.min(days, RAMP_DAYS_PER_LEVEL + 1) : days, rampBlockedReason: null, rampLastTickDate: today };
  await prisma.emailAccount.update({ where: { id: acc.id }, data });
  Object.assign(acc, data);
  if (promote) {
    await logActivity({
      action: "sending_ramp_up",
      type: "info",
      title: `Palier d'envoi — ${acc.email}`,
      details: `${tierLimit(level)} → ${tierLimit(level + 1)} / jour`,
      workspaceId: acc.workspaceId,
    });
  }
}

/** Passage quotidien de toutes les boîtes (d'un espace de travail ou de tous). */
export async function advanceRamps(opts: { workspaceId?: string; now?: Date } = {}): Promise<number> {
  const accounts = (await prisma.emailAccount.findMany({
    where: opts.workspaceId ? { workspaceId: opts.workspaceId } : {},
    orderBy: { workspaceId: "asc" },
  })) as unknown as RampAccount[];
  const holidays = new Map<string, HolidayPause | null>();
  let n = 0;
  for (const acc of accounts) {
    if (!holidays.has(acc.workspaceId)) holidays.set(acc.workspaceId, await getHolidayPause(acc.workspaceId));
    try {
      await tickRamp(acc, holidays.get(acc.workspaceId) ?? null, opts.now);
      n++;
    } catch (err) {
      console.error(`[ramp] ${acc.email} :`, err instanceof Error ? err.message : err);
    }
  }
  return n;
}

// Un passage par espace de travail et par jour au moment d'envoyer (en plus de la tâche horaire)
const tickedToday = new Map<string, string>();
export async function ensureRampTicked(workspaceId: string, now: Date = new Date()): Promise<void> {
  const today = quebecDateString(now);
  if (tickedToday.get(workspaceId) === today) return;
  await advanceRamps({ workspaceId, now });
  tickedToday.set(workspaceId, today);
}

/** Tests : oublier les passages mémorisés. */
export function resetRampTickCache() {
  tickedToday.clear();
}

/** Premier envoi de campagne de la boîte : le palier 1 commence aujourd'hui (jour 1). */
export async function startRampIfNeeded(accountId: string, now: Date = new Date()): Promise<void> {
  await prisma.emailAccount.updateMany({
    where: { id: accountId, rampStartedAt: null },
    data: { rampStartedAt: now, rampLevel: 1, rampDaysAtLevel: 1, rampLastTickDate: quebecDateString(now) },
  });
}

/**
 * Maximum par jour d'une campagne : somme des paliers des boîtes (automatique), ou la valeur manuelle
 * si elle est plus basse (Campaign.maxPerDayOverride). L'ancien champ maxPerDay (30) est ignoré.
 */
export async function campaignDailyMax(campaignId: string, workspaceId: string): Promise<{ max: number; auto: number; override: number | null }> {
  const auto = await workspaceSendingCapacity(workspaceId);
  const c = await prisma.campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { maxPerDayOverride: true } });
  const override = c?.maxPerDayOverride ?? null;
  return { max: override !== null ? Math.min(override, auto) : auto, auto, override };
}

/** Somme des limites effectives (paliers ou limites fixes) des boîtes qui ne sont pas en pause. */
export async function workspaceSendingCapacity(workspaceId: string): Promise<number> {
  const accounts = await prisma.emailAccount.findMany({
    where: { workspaceId, status: { in: ["ACTIVE", "WARMING"] } },
    select: { status: true, dailyLimit: true, rampEnabled: true, rampLevel: true },
  });
  return accounts.reduce((sum, a) => sum + effectiveProspectLimit(a), 0);
}
