import { NextRequest, NextResponse } from "next/server";
import { getWorkspaceContext } from "@/lib/workspace";
import { enqueueEnrichment, EnrichConflictError } from "@/lib/enrichment-queue";

// POST /api/prospects/deep-enrich — body: { ids: string[] }
// Approfondissement (annuaires + plus de pages) dans la file persistante : survit aux redémarrages.
export async function POST(req: NextRequest) {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non autorisé" }, { status: 401 });

  const { ids } = (await req.json().catch(() => ({}))) as { ids?: string[] };
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: "Aucun prospect sélectionné" }, { status: 400 });
  }
  try {
    const r = await enqueueEnrichment({ workspaceId: ctx.workspaceId, prospectIds: ids, kind: "deep" });
    if (!r.jobId) return NextResponse.json({ error: "Aucun prospect trouvé" }, { status: 404 });
    return NextResponse.json({ started: r.added, total: r.total, appended: r.appended });
  } catch (error) {
    if (error instanceof EnrichConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    console.error("[deep-enrich] mise en file échouée:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Échec" }, { status: 500 });
  }
}
