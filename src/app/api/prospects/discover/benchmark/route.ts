import { NextResponse } from "next/server";
import { getWorkspaceContext } from "@/lib/workspace";
import {
  enqueueBenchmark, cancelDiscovery, getDiscoveryProgress, DiscoveryConflictError, DiscoveryInputError,
} from "@/lib/discovery-queue";

// Banc d'essai de la découverte (mesure réelle avant / après, rien n'est enregistré dans la liste).
// Coût : environ 5–8 $ US de recherches Outscraper.

export async function GET() {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  return NextResponse.json(await getDiscoveryProgress(ctx.workspaceId, "benchmark"));
}

export async function POST() {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  try {
    const started = await enqueueBenchmark({ workspaceId: ctx.workspaceId, userId: ctx.userId });
    return NextResponse.json({ started: true, ...started }, { status: 202 });
  } catch (error) {
    if (error instanceof DiscoveryConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof DiscoveryInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("[discover/benchmark] lancement impossible:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Banc d'essai impossible" }, { status: 500 });
  }
}

export async function DELETE() {
  const ctx = await getWorkspaceContext();
  if (!ctx) return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  return NextResponse.json({ cancelled: await cancelDiscovery(ctx.workspaceId, "benchmark") });
}
