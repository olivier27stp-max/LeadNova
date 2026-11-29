import { NextResponse, NextRequest } from "next/server";
import { clearQueryLog } from "@/lib/discovery";
import {
  enqueueDiscovery, cancelDiscovery, getDiscoveryProgress, DiscoveryConflictError, DiscoveryInputError,
} from "@/lib/discovery-queue";
import { logActivity } from "@/lib/activity";
import { getWorkspaceContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";

// La découverte tourne dans une file PERSISTANTE (src/lib/discovery-queue.ts) : elle survit aux déploiements,
// aux redémarrages et aux changements de page. La page suit l'avancement par GET et lit le résultat dans progress.result.

export async function GET() {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ status: "idle" });
  return NextResponse.json(await getDiscoveryProgress(ctx.workspaceId));
}

export async function DELETE(request: NextRequest) {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  // ?memory=1 : oublier les recherches déjà faites (la prochaine découverte les refait toutes)
  if (request.nextUrl.searchParams.get("memory") === "1") {
    await clearQueryLog(ctx.workspaceId);
    await logActivity({
      workspaceId: ctx.workspaceId,
      action: "settings_updated",
      type: "info",
      title: "Mémoire des recherches effacée",
      details: "La prochaine découverte refera toutes les recherches Google Maps",
    });
    return NextResponse.json({ cleared: true });
  }
  const cancelled = await cancelDiscovery(ctx.workspaceId);
  if (cancelled) {
    await logActivity({
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      action: "discovery_cancel_requested",
      type: "warning",
      title: "Arrêt de la découverte demandé",
    });
  }
  return NextResponse.json({ cancelled });
}

export async function POST(request: NextRequest) {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  const workspaceId = ctx.workspaceId;

  let body: { city?: string; industry?: string; targetCount?: number; campaignId?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Requête invalide" }, { status: 400 });
  }
  const { city, industry, targetCount, campaignId } = body;
  const target = Math.max(1, Number(targetCount) || 10);
  if (!city) return NextResponse.json({ error: "Ville requise" }, { status: 400 });

  try {
    // Limite de découvertes de l'abonnement
    const settingsRow = await prisma.appSettings.findFirst({ where: { workspaceId }, select: { data: true } });
    const settingsData = (settingsRow?.data as Record<string, unknown>) || {};
    const subscription = (settingsData.subscription as Record<string, unknown>) || {};
    const maxDiscoveries = (subscription.maxDiscoveriesPerMonth as number) || 5000;
    const usedDiscoveries = (subscription.discoveriesUsedThisMonth as number) || 0;
    const periodStart = subscription.currentPeriodStart as string | undefined;
    const now = new Date();
    const periodDate = periodStart ? new Date(periodStart) : null;
    const isNewMonth = !periodDate || periodDate.getMonth() !== now.getMonth() || periodDate.getFullYear() !== now.getFullYear();
    const currentUsed = isNewMonth ? 0 : usedDiscoveries;
    if (currentUsed >= maxDiscoveries) {
      return NextResponse.json(
        { error: `Limite de découvertes atteinte (${maxDiscoveries.toLocaleString()}/mois). Passez à un plan supérieur dans Paramètres > Plans et tarifs.` },
        { status: 429 }
      );
    }
    const maxToFind = Math.min(target, maxDiscoveries - currentUsed);

    if (campaignId) {
      const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { id: true } });
      if (!campaign) return NextResponse.json({ error: "Campagne introuvable" }, { status: 404 });
    }

    const started = await enqueueDiscovery({
      workspaceId,
      city,
      industry,
      target: maxToFind,
      campaignId: campaignId || null,
      userId: ctx.userId,
    });
    return NextResponse.json({ started: true, ...started }, { status: 202 });
  } catch (error) {
    if (error instanceof DiscoveryConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof DiscoveryInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("[discover] lancement impossible:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Découverte impossible" }, { status: 500 });
  }
}
