import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { importIntoCampaign } from "@/lib/campaign-import";
import { MAX_IMPORT_ROWS } from "@/lib/sheet-import";

export const maxDuration = 300;

// POST: importe une liste (CSV, Excel, Google Sheets déjà lue par l'interface) dans la campagne
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireWorkspaceContext();
    const { id } = await params;
    const { prospects, fileName } = (await request.json()) as { prospects?: unknown; fileName?: unknown };
    if (!Array.isArray(prospects) || prospects.length === 0) {
      return NextResponse.json({ error: "Aucun prospect à importer" }, { status: 400 });
    }
    if (prospects.length > MAX_IMPORT_ROWS) {
      return NextResponse.json({ error: `Maximum ${MAX_IMPORT_ROWS} prospects par importation` }, { status: 400 });
    }
    const campaign = await prisma.campaign.findFirst({
      where: { id, workspaceId: ctx.workspaceId },
      select: { id: true, name: true },
    });
    if (!campaign) return NextResponse.json({ error: "Campagne introuvable" }, { status: 404 });

    const result = await importIntoCampaign(ctx.workspaceId, id, prospects);
    await logActivity({
      action: "import_csv",
      type: "success",
      title: `Liste importée dans « ${campaign.name} »`,
      details: `${result.created} nouveau(x), ${result.existing} déjà dans LeadNova, ${result.repeated + result.archived + result.blocked + result.invalid} ignoré(s)`,
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      relatedEntityType: "campaign",
      relatedEntityId: id,
      importBatchId: result.created > 0 ? result.batchId : undefined,
      metadata: { ...result, total_rows: prospects.length, import_file_name: typeof fileName === "string" ? fileName.slice(0, 200) : undefined },
    });
    return NextResponse.json(result);
  } catch (error) {
    console.error("Campaign import error:", error);
    return handleWorkspaceError(error);
  }
}
