import { NextRequest, NextResponse } from "next/server";
import { selectBatchIds } from "@/lib/enrichment";
import { cancelEnrichment, enqueueEnrichment, EnrichConflictError, getEnrichmentProgress } from "@/lib/enrichment-queue";
import { getWorkspaceContext } from "@/lib/workspace";

// Enrichissement : file persistante en base (src/lib/enrichment-queue.ts).
// Survit aux changements de page, aux rechargements, aux redémarrages et aux déploiements.

async function getWsId(): Promise<string | null> {
  const ctx = await getWorkspaceContext();
  return ctx?.workspaceId ?? null;
}

const unauthorized = () => NextResponse.json({ error: "Non autorisé" }, { status: 401 });

/** Avertissement si les recherches externes sont désactivées (seul le site web sera analysé). */
function missingKeysWarning(): string | undefined {
  const missing: string[] = [];
  if (!process.env.SERPER_API_KEY) missing.push("SERPER_API_KEY (recherche web)");
  if (!process.env.OUTSCRAPER_API_KEY && !process.env.GOOGLE_PLACES_API_KEY) {
    missing.push("OUTSCRAPER_API_KEY ou GOOGLE_PLACES_API_KEY (Google Maps)");
  }
  if (missing.length === 0) return undefined;
  return `Clés API manquantes : ${missing.join(", ")}. L'enrichissement se limitera au site web des prospects ; ceux sans site ne pourront pas être complétés.`;
}

// GET — avancement (lu en base)
export async function GET() {
  const wsId = await getWsId();
  if (!wsId) return unauthorized();
  return NextResponse.json(await getEnrichmentProgress(wsId));
}

// DELETE — arrêter
export async function DELETE() {
  const wsId = await getWsId();
  if (!wsId) return unauthorized();
  const cancelled = await cancelEnrichment(wsId);
  return NextResponse.json({ cancelled });
}

// POST — { prospectIds: string[] } | { batch: true, limit } | { prospectId }
export async function POST(request: NextRequest) {
  const wsId = await getWsId();
  if (!wsId) return unauthorized();
  const warning = missingKeysWarning();
  const body = await request.json().catch(() => ({}));
  const { prospectId, prospectIds, batch, limit } = body as { prospectId?: string; prospectIds?: string[]; batch?: boolean; limit?: number };

  try {
    let ids: string[];
    if (Array.isArray(prospectIds) && prospectIds.length > 0) ids = prospectIds;
    else if (batch) ids = await selectBatchIds(Math.min(Math.max(Number(limit) || 10, 1), 5000), wsId);
    else if (typeof prospectId === "string" && prospectId) ids = [prospectId];
    else return NextResponse.json({ error: "prospectId, prospectIds ou batch requis" }, { status: 400 });

    if (ids.length === 0) {
      return NextResponse.json({ message: "Aucun prospect à enrichir", status: "empty", total: 0 });
    }
    const r = await enqueueEnrichment({ workspaceId: wsId, prospectIds: ids, kind: "enrich" });
    if (!r.jobId) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
    return NextResponse.json({
      message: !r.appended ? "Enrichissement démarré"
        : r.added ? `${r.added} prospect(s) ajouté(s) à l'enrichissement en cours`
        : "Ces prospects sont déjà dans l'enrichissement en cours",
      status: "started",
      added: r.added,
      total: r.total,
      appended: r.appended,
      ...(warning ? { warning } : {}),
    });
  } catch (error) {
    if (error instanceof EnrichConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    console.error("[enrich] mise en file échouée:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Échec de l'enrichissement" }, { status: 500 });
  }
}
