// Page Appels : colonne « Info » (statut d'appel) et colonne « Détails ».
// Info → Pipeline : Booked demo = « Closing call prévu », Closed = « Payant », Not interested = « Perdu », Follow up = rien.
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { setSalesStage, stageRank } from "@/lib/sales-pipeline";
import { CALL_INFO, CALL_INFO_STAGE, type CallInfo } from "@/lib/call-options";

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

  await prisma.prospect.update({ where: { id: p.id }, data: { callInfo: o.info } });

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
  return { callInfo: o.info, salesStage };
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
