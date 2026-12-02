// Page Appels : colonne « Info » (statut d'appel) et colonne « Détails ».
// Info → Pipeline : Booked demo = « Closing call prévu », Closed = « Payant », Not interested = « Perdu », Follow up = rien.
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { setSalesStage, stageRank } from "@/lib/sales-pipeline";
import { CALL_INFO, CALL_INFO_STAGE, type CallInfo } from "@/lib/call-options";
import { conversionChance } from "@/lib/conversion-score";
import { engagementScore } from "@/lib/engagement-score";

export function isCallInfo(v: unknown): v is CallInfo {
  return typeof v === "string" && v in CALL_INFO;
}

/**
 * Enregistre le statut d'appel et déplace le prospect dans le Pipeline.
 * Choix fait à la main : un prospect « Perdu » peut revenir (Booked demo / Closed), mais on ne recule
 * jamais un prospect déjà plus loin (ex. Payant → Booked demo : reste Payant ; Payant → Not interested : reste Payant).
 */
export async function applyCallInfo(o: { workspaceId: string; prospectId: string; info: CallInfo | null; userId?: string | null }) {
  const p = await prisma.prospect.findFirst({
    where: { id: o.prospectId, workspaceId: o.workspaceId },
    select: { id: true, companyName: true, salesStage: true, callInfo: true },
  });
  if (!p) return null;
  const previousInfo = p.callInfo; // lu avant la mise à jour
  const previousStage = p.salesStage;

  // Plus « Follow up » : sa relance n'a plus de raison d'être (retirée des Rappels et de la ligne)
  const dropFollowUp = previousInfo === "FOLLOW_UP" && o.info !== "FOLLOW_UP";
  await prisma.prospect.update({ where: { id: p.id }, data: { callInfo: o.info, ...(dropFollowUp ? { callbackAt: null } : {}) } });

  let salesStage = previousStage;
  const target = o.info ? CALL_INFO_STAGE[o.info] : null;
  if (target === "LOST") {
    if (previousStage !== "WON" && previousStage !== "LOST") salesStage = "LOST";
  } else if (target) {
    if (previousStage === "LOST" || stageRank(previousStage) < stageRank(target)) salesStage = target;
  }
  if (salesStage !== previousStage) {
    await setSalesStage({
      workspaceId: o.workspaceId,
      prospectId: p.id,
      companyName: p.companyName,
      from: previousStage,
      to: salesStage as Parameters<typeof setSalesStage>[0]["to"],
      userId: o.userId ?? null,
    });
  }

  if (o.info !== previousInfo) {
    await logActivity({
      action: "call_info",
      type: "info",
      title: `${p.companyName} : ${o.info ? CALL_INFO[o.info] : "statut d'appel retiré"}`,
      userId: o.userId ?? undefined,
      workspaceId: o.workspaceId,
      relatedEntityType: "prospect",
      relatedEntityId: p.id,
      metadata: { from: previousInfo ?? "", to: o.info ?? "" },
    });
  }
  return { callInfo: o.info, salesStage, ...(dropFollowUp ? { callbackAt: null } : {}) };
}

/** Colonne « Détails » : texte libre, 2000 caractères au plus. */
export async function saveCallDetails(o: { workspaceId: string; prospectId: string; details: string }) {
  const text = o.details.trim().slice(0, 2000);
  const r = await prisma.prospect.updateMany({
    where: { id: o.prospectId, workspaceId: o.workspaceId },
    data: { callDetails: text || null },
  });
  return r.count > 0 ? { callDetails: text || null } : null;
}

/** Étoile « favori » de la page Appels. */
export async function setCallFavorite(o: { workspaceId: string; prospectId: string; favorite: boolean }) {
  const r = await prisma.prospect.updateMany({
    where: { id: o.prospectId, workspaceId: o.workspaceId },
    data: { callFavorite: o.favorite },
  });
  return r.count > 0 ? { callFavorite: o.favorite } : null;
}

/**
 * Date de relance « dans N jours » : date du Québec + N jours, vers 9 h – 10 h (14 h UTC), pour que le jour
 * affiché soit le même partout en Amérique du Nord. Le nombre de jours restants est recalculé chaque jour par la page.
 */
export function followUpDate(days: number, now = new Date()): Date {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Montreal", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days, 14, 0, 0));
}

/**
 * Rappel du prospect après un appel enregistré (journal d'appel, boutons « Aucune réponse » / « Une réponse ») :
 * - champ « Rappel » absent (boutons rapides de la page Appels) : rien ne change ;
 * - une date : elle remplace le rappel ;
 * - vide : le rappel est retiré (rappel fait), SAUF la relance d'un « Follow up », qui ne se change que par ses
 *   propres boutons (ou une nouvelle date).
 */
export function callbackAfterCall(o: { sent: boolean; callbackAt: Date | null; callInfo: string | null }): { callbackAt: Date | null } | Record<string, never> {
  if (!o.sent) return {};
  if (o.callbackAt === null && o.callInfo === "FOLLOW_UP") return {};
  return { callbackAt: o.callbackAt };
}

/** Statut « Follow up » : relancer dans N jours (0 = aujourd'hui), ou retirer la relance (null). Prospect.callbackAt = « Rappels ». */
export async function setFollowUp(o: { workspaceId: string; prospectId: string; days: number | null; userId?: string | null }) {
  const p = await prisma.prospect.findFirst({ where: { id: o.prospectId, workspaceId: o.workspaceId }, select: { id: true, companyName: true } });
  if (!p) return null;
  const callbackAt = o.days === null ? null : followUpDate(o.days);
  await prisma.prospect.update({ where: { id: p.id }, data: { callbackAt } });
  await logActivity({
    action: "call_follow_up",
    type: "info",
    title: `${p.companyName} : ${o.days === null ? "relance retirée" : o.days === 0 ? "relance aujourd'hui" : `relance dans ${o.days} jour${o.days > 1 ? "s" : ""}`}`,
    userId: o.userId ?? undefined,
    workspaceId: o.workspaceId,
    relatedEntityType: "prospect",
    relatedEntityId: p.id,
    metadata: { days: o.days ?? "", callbackAt: callbackAt?.toISOString() ?? "" },
  });
  return { callbackAt: callbackAt ? callbackAt.toISOString() : null };
}

/**
 * Fiche d'appel : la même fiche que la page Prospects (coordonnées, propriétaire, signaux, engagement, chance de
 * conversion, campagnes) + courriels envoyés et réponses, appels précédents, enregistrements.
 */
export async function callCard(workspaceId: string, prospectId: string) {
  const row = await prisma.prospect.findFirst({ where: { id: prospectId, workspaceId } });
  if (!row) return null;
  const p = { ...row, conversion: conversionChance(row), engagement: engagementScore(row) };
  const emails = await prisma.emailActivity.findMany({
    where: { prospectId: p.id },
    orderBy: { sentAt: "desc" },
    take: 10,
    select: {
      id: true, sentAt: true, emailSubject: true, isFollowUp: true, followUpIndex: true, openCount: true, clickCount: true,
      repliedAt: true, replySentiment: true, replySnippet: true, campaign: { select: { name: true } },
    },
  });
  const calls = await prisma.callLog.findMany({
    where: { prospectId: p.id },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, createdAt: true, outcome: true, whoAnswered: true, notes: true },
  });
  const callCount = await prisma.callLog.count({ where: { prospectId: p.id } });
  const links = await prisma.campaignContact.findMany({
    where: { prospectId: p.id },
    select: { campaign: { select: { id: true, name: true, number: true } } },
  });
  const campaigns = links.map((l) => l.campaign).filter(Boolean);
  // Enregistrements prêts (l'audio passe par /api/calls/recordings/[id], jamais un lien Twilio)
  const recordings = await prisma.callRecording.findMany({
    where: { workspaceId, prospectId: p.id, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, createdAt: true, durationSec: true },
  });
  return { prospect: p, emails, calls, callCount, campaigns, recordings };
}
