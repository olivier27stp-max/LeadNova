import { prisma } from "@/lib/db";
import { quebecDateString, quebecWarmupDay } from "@/lib/quebec-time";
import { effectiveProspectLimit } from "@/lib/prospect-limit";

export { effectiveProspectLimit };

/**
 * Multi-sender rotation system.
 * Picks the next available EmailAccount using round-robin,
 * respecting daily limits and account status.
 * Returns null if no accounts available (the send is deferred — never the main SMTP).
 *
 * Préchauffage : il est fait par un service externe. Une boîte « WARMING » reste en préchauffage
 * jusqu'à ce qu'on la passe à la main en « ACTIVE ». Limite du jour = palier de la montée progressive
 * (5 → 10 → 15 → 20, voir sending-ramp.ts), ou limite fixe si la montée automatique est désactivée.
 */



// Journée = heure du Québec (le serveur tourne en UTC)
const TODAY_FORMAT = () => quebecDateString();

/** Get the next available account with remaining daily capacity (round-robin by lastUsedAt).
 *  ACTIVE et WARMING ; limite = effectiveProspectLimit (palier ou limite fixe, 0 = sautée). */
export async function getNextSendingAccount(workspaceId: string) {
  const today = TODAY_FORMAT();
  // Paliers à jour avant de choisir (une fois par jour et par espace de travail)
  const { ensureRampTicked } = await import("@/lib/sending-ramp-server");
  await ensureRampTicked(workspaceId);

  // Get all sendable accounts (ACTIVE + WARMING) for this workspace
  const accounts = await prisma.emailAccount.findMany({
    where: { workspaceId, status: { in: ["ACTIVE", "WARMING"] } },
    orderBy: { lastUsedAt: "asc" }, // round-robin: least recently used first
  });

  if (accounts.length === 0) return null;

  for (const account of accounts) {
    // Nouvelle journée (date du Québec) : compteur du jour remis à zéro, jour de préchauffage recalculé
    if (account.sentTodayDate !== today) {
      const updateData: Record<string, unknown> = { sentToday: 0, sentTodayDate: today };
      if (account.status === "WARMING") {
        updateData.warmupDayNumber = quebecWarmupDay(account.warmupStartedAt);
        account.warmupDayNumber = updateData.warmupDayNumber as number;
      }
      await prisma.emailAccount.update({
        where: { id: account.id },
        data: updateData,
      });
      account.sentToday = 0;
    }

    // Boîte à 0 (limite fixe à 0) : sautée
    if (account.sentToday < effectiveProspectLimit(account)) {
      return account;
    }
  }

  // All accounts exhausted their daily limit
  return null;
}

/** Record a send: increment counters, create log entry. Plus de passage automatique en « ACTIVE ».
 *  Premier envoi de campagne de la boîte : le palier 1 de la montée progressive commence. */
export async function recordAccountSend(accountId: string, activityId?: string) {
  const today = TODAY_FORMAT();
  const { startRampIfNeeded } = await import("@/lib/sending-ramp-server");
  await startRampIfNeeded(accountId);

  await prisma.emailAccount.update({
    where: { id: accountId },
    data: {
      sentToday: { increment: 1 },
      totalSent: { increment: 1 },
      sentTodayDate: today,
      lastUsedAt: new Date(),
    },
  });

  await prisma.emailSendLog.create({
    data: {
      emailAccountId: accountId,
      emailActivityId: activityId || null,
      type: "campaign",
    },
  });
}

/** Get total remaining capacity across all active accounts for a workspace */
export async function getRemainingCapacity(workspaceId: string): Promise<number> {
  const today = TODAY_FORMAT();

  const accounts = await prisma.emailAccount.findMany({
    where: { workspaceId, status: { in: ["ACTIVE", "WARMING"] } },
    select: { status: true, dailyLimit: true, sentToday: true, sentTodayDate: true, rampEnabled: true, rampLevel: true },
  });

  let total = 0;
  for (const a of accounts) {
    const sent = a.sentTodayDate === today ? a.sentToday : 0;
    total += Math.max(0, effectiveProspectLimit(a) - sent);
  }
  return total;
}

/** Check if workspace has multi-sender enabled (has at least 1 EmailAccount) */
export async function hasMultiSender(workspaceId: string): Promise<boolean> {
  const count = await prisma.emailAccount.count({ where: { workspaceId } });
  return count > 0;
}

/** Get all WARMING accounts for warm-up processing */
export async function getWarmupAccounts(workspaceId: string) {
  return prisma.emailAccount.findMany({
    where: { workspaceId, status: "WARMING" },
    orderBy: { sortOrder: "asc" },
  });
}

/** Record a warm-up send */
export async function recordWarmupSend(accountId: string) {
  const today = TODAY_FORMAT();

  await prisma.emailAccount.update({
    where: { id: accountId },
    data: {
      sentToday: { increment: 1 },
      totalSent: { increment: 1 },
      sentTodayDate: today,
      lastUsedAt: new Date(),
    },
  });

  await prisma.emailSendLog.create({
    data: {
      emailAccountId: accountId,
      type: "warmup",
    },
  });
}

/** Courriel « Tester » d'une campagne : compte dans la journée de la boîte (sans promotion de préchauffage) */
export async function recordTestSend(accountId: string) {
  await prisma.emailAccount.update({
    where: { id: accountId },
    data: { sentToday: { increment: 1 }, totalSent: { increment: 1 }, sentTodayDate: TODAY_FORMAT(), lastUsedAt: new Date() },
  });
  await prisma.emailSendLog.create({ data: { emailAccountId: accountId, type: "test" } });
}

/** Calculate warm-up volume for a given day number */
export function getWarmupVolume(dayNumber: number, dailyLimit: number): number {
  // Day 1: 5, Day 2: 10, Day 3: 15... capped at dailyLimit
  return Math.min(5 * dayNumber, dailyLimit);
}

/** Build SMTP config from an EmailAccount record */
export function buildAccountSmtpConfig(account: {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
}) {
  return {
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpPort === 465,
    auth: {
      user: account.smtpUser,
      pass: account.smtpPass,
    },
  };
}

/**
 * Au moins une boîte d'envoi (ACTIVE ou WARMING) a encore de la capacité aujourd'hui ?
 * Lecture seule (contrairement à getNextSendingAccount qui remet les compteurs du jour à zéro).
 */
export async function hasSendingCapacity(workspaceId: string): Promise<boolean> {
  const today = TODAY_FORMAT();
  const accounts = await prisma.emailAccount.findMany({
    where: { workspaceId, status: { in: ["ACTIVE", "WARMING"] } },
    select: { status: true, dailyLimit: true, sentToday: true, sentTodayDate: true, rampEnabled: true, rampLevel: true },
  });
  for (const a of accounts) {
    const sent = a.sentTodayDate === today ? a.sentToday : 0;
    if (sent < effectiveProspectLimit(a)) return true;
  }
  return false;
}
