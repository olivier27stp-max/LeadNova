import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { parseDashboardFilters } from "@/lib/dashboard-filters";
import { getDashboardStats } from "@/lib/dashboard-stats";

// GET /api/dashboard/stats?period=today|7|30|90|all|custom&from=YYYY-MM-DD&to=YYYY-MM-DD&campaigns=id1,id2
// Période en heure de Montréal (défaut : 30 jours) ; sans « campaigns » : toutes les campagnes.
// Les deux filtres s'appliquent à tous les indicateurs, au tableau des boîtes d'envoi et aux listes récentes.
export async function GET(request: NextRequest) {
  try {
    const { workspaceId } = await requireWorkspaceContext();
    const filters = parseDashboardFilters(request.nextUrl.searchParams);
    const stats = await getDashboardStats(workspaceId, filters);
    return NextResponse.json(stats);
  } catch (error) {
    console.error("Dashboard stats error:", error);
    return handleWorkspaceError(error);
  }
}
