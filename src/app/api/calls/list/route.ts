import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { recordingSummaries } from "@/lib/call-recording";

// GET /api/calls/list?campaignId=<id>|none|(vide = toutes) — lignes du tableau de la page Appels
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireWorkspaceContext();
    const campaignId = request.nextUrl.searchParams.get("campaignId") || "";
    const where: Record<string, unknown> = { workspaceId: ctx.workspaceId, archivedAt: null };
    if (campaignId === "none") where.campaignContacts = { none: {} };
    else if (campaignId) where.campaignContacts = { some: { campaignId } };

    const rows = await prisma.prospect.findMany({
      where,
      orderBy: { companyName: "asc" },
      take: 5000,
      select: {
        id: true, companyName: true, ownerName: true, city: true, email: true, emailGuessed: true, phone: true,
        reviewCount: true, emailStatus: true, salesStage: true,
        lastCallAt: true, lastCallOutcome: true, callInfo: true, callDetails: true, callFavorite: true, callbackAt: true,
      },
    });

    // Nombre d'appels par prospect (une seule requête)
    const counts = await prisma.callLog.groupBy({
      by: ["prospectId"],
      where: { workspaceId: ctx.workspaceId, prospectId: { in: rows.map((r) => r.id) } },
      _count: { _all: true },
    });
    const byId = new Map(counts.map((c) => [c.prospectId, c._count._all]));
    // Enregistrements prêts par prospect (une seule requête)
    const recs = await recordingSummaries(ctx.workspaceId, rows.map((r) => r.id));

    return NextResponse.json({
      rows: rows.map((r) => {
        const rec = recs.get(r.id);
        return { ...r, callCount: byId.get(r.id) ?? 0, recordingCount: rec?.count ?? 0, lastRecordingId: rec?.lastId ?? null, lastRecordingSec: rec?.lastSec ?? null };
      }),
    });
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
