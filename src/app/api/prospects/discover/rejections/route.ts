import { NextResponse, NextRequest } from "next/server";
import { getWorkspaceContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { createProspectFromResult, findExistingProspect, type SearchResult } from "@/lib/discovery";
import { eligibleKnown } from "@/lib/discovery-queue";

// Onglet « Rejetés » : les entreprises écartées par les filtres d'une découverte, avec le motif,
// pour vérifier les filtres et repêcher une entreprise en un clic.

const STAGE_LABELS: Record<string, string> = {
  industrie: "Autre industrie",
  categorie_google: "Catégorie Google",
  categorie_generique: "Catégorie générique non prouvée",
  mot_bloque: "Mot bloqué",
  nombre_avis: "Nombre d'avis",
  verification_site: "Vérification du site",
  nom_invalide: "Nom invalide",
};

export async function GET(request: NextRequest) {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  const requested = request.nextUrl.searchParams.get("jobId");
  const job = await prisma.discoveryJob.findFirst({
    where: { workspaceId: ctx.workspaceId, kind: "discover", ...(requested ? { id: requested } : {}) },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, status: true, settings: true },
  });
  if (!job) return NextResponse.json({ jobId: null, total: 0, byStage: {}, items: [], stageLabels: STAGE_LABELS });

  const rows = await prisma.discoveryRejection.findMany({
    where: { jobId: job.id, workspaceId: ctx.workspaceId },
    orderBy: { createdAt: "asc" },
    take: 1000,
  });
  const byStage: Record<string, number> = {};
  for (const r of rows) byStage[r.stage] = (byStage[r.stage] ?? 0) + 1;
  const items = rows.map((r) => {
    const d = (r.data ?? {}) as Partial<SearchResult>;
    return {
      id: r.id,
      companyName: r.companyName,
      city: r.city,
      stage: r.stage,
      reason: r.reason,
      rescuedAt: r.rescuedAt,
      prospectId: r.prospectId,
      website: d.website ?? null,
      phone: d.phone ?? null,
      category: d.mainCategory || d.googleCategory || null,
      reviewCount: d.reviewCount ?? null,
      googleMapsUrl: d.googleMapsUrl ?? null,
      query: d._searchQuery ?? null,
    };
  });
  return NextResponse.json({ jobId: job.id, createdAt: job.createdAt, status: job.status, total: rows.length, byStage, items, stageLabels: STAGE_LABELS });
}

/** Repêcher : crée le prospect (et l'ajoute à la campagne de la découverte s'il y en a une). */
export async function POST(request: NextRequest) {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  let body: { id?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Requête invalide" }, { status: 400 });
  }
  if (!body.id) return NextResponse.json({ error: "Rejet requis" }, { status: 400 });

  const rejection = await prisma.discoveryRejection.findFirst({ where: { id: body.id, workspaceId: ctx.workspaceId } });
  if (!rejection) return NextResponse.json({ error: "Rejet introuvable" }, { status: 404 });
  if (rejection.rescuedAt) return NextResponse.json({ error: "Déjà repêché", prospectId: rejection.prospectId }, { status: 409 });
  const job = await prisma.discoveryJob.findUnique({ where: { id: rejection.jobId }, select: { id: true, batchId: true, campaignId: true } });

  try {
    const result = rejection.data as unknown as SearchResult;
    // Déjà dans la liste (identifiant Google, nom + ville, téléphone ou site) : jamais de doublon
    const existing = await findExistingProspect(ctx.workspaceId, result);
    if (existing?.archived) {
      return NextResponse.json({ error: "Cette entreprise est déjà dans ta liste, archivée." }, { status: 409 });
    }
    const saved = existing
      ? { id: existing.id, created: false }
      : await createProspectFromResult(result, { workspaceId: ctx.workspaceId, batchId: job?.batchId });
    if (!saved) {
      return NextResponse.json({ error: "Cette entreprise est déjà dans ta liste, archivée." }, { status: 409 });
    }
    // Pris d'un seul coup (écriture conditionnelle) : deux onglets ou deux personnes qui repêchent au même moment
    // ne notent jamais deux « Repêché » ; l'autre requête a seulement retrouvé la même fiche (jamais de doublon)
    const claim = await prisma.discoveryRejection.updateMany({
      where: { id: rejection.id, workspaceId: ctx.workspaceId, rescuedAt: null },
      data: { rescuedAt: new Date(), prospectId: saved.id },
    });
    if (claim.count === 0) return NextResponse.json({ error: "Déjà repêché", prospectId: saved.id }, { status: 409 });
    let addedToCampaign = false;
    if (job) {
      await prisma.discoveryJobProspect.createMany({
        data: [{ jobId: job.id, workspaceId: ctx.workspaceId, prospectId: saved.id, kind: saved.created ? "NEW" : "KNOWN" }],
        skipDuplicates: true,
      });
      if (job.campaignId) {
        const campaign = await prisma.campaign.findFirst({ where: { id: job.campaignId, workspaceId: ctx.workspaceId }, select: { id: true } });
        // Déjà connu : même règle que la découverte (jamais contacté, dans aucune autre campagne)
        const allowed = campaign && (saved.created || (await eligibleKnown(ctx.workspaceId, campaign.id, [saved.id])).length === 1);
        if (campaign && allowed) {
          const { count } = await prisma.campaignContact.createMany({ data: [{ campaignId: campaign.id, prospectId: saved.id }], skipDuplicates: true });
          addedToCampaign = count > 0;
        }
      }
    }
    await logActivity({
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      action: "discovery_rescued",
      type: "success",
      title: `Repêché : ${rejection.companyName}`,
      details: `Rejeté pour « ${rejection.reason} »${addedToCampaign ? " — ajouté à la campagne de la découverte" : ""}`,
      relatedEntityType: "prospect",
      relatedEntityId: saved.id,
      metadata: { rejectionId: rejection.id, jobId: rejection.jobId, stage: rejection.stage, created: saved.created, addedToCampaign },
    });
    return NextResponse.json({ prospectId: saved.id, created: saved.created, addedToCampaign });
  } catch (error) {
    console.error("[discover/rejections] repêchage impossible:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Repêchage impossible" }, { status: 500 });
  }
}
