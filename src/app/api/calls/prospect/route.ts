import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { applyCallInfo, callCard, isCallInfo, saveCallDetails, setCallFavorite, setFollowUp } from "@/lib/call-info";

// GET /api/calls/prospect?id= — fiche d'appel (infos, courriels envoyés et réponses, appels précédents)
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireWorkspaceContext();
    const id = request.nextUrl.searchParams.get("id");
    const card = id ? await callCard(ctx.workspaceId, id) : null;
    if (!card) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
    return NextResponse.json(card);
  } catch (error) {
    return handleWorkspaceError(error);
  }
}

// PATCH /api/calls/prospect — { prospectId, callInfo?: FOLLOW_UP|DEMO_BOOKED|NOT_INTERESTED|CLOSED|null, callDetails?: string,
//   callFavorite?: boolean, followUpDays?: 0..365 | null (relance du « Follow up » ; null = retirée) }
export async function PATCH(request: NextRequest) {
  try {
    const ctx = await requireWorkspaceContext();
    const body = await request.json().catch(() => ({}));
    if (typeof body.prospectId !== "string") return NextResponse.json({ error: "Prospect requis" }, { status: 400 });
    const out: Record<string, unknown> = {};

    if (body.callInfo !== undefined) {
      const info = body.callInfo === null || body.callInfo === "" ? null : isCallInfo(body.callInfo) ? body.callInfo : undefined;
      if (info === undefined) return NextResponse.json({ error: "Statut d'appel invalide" }, { status: 400 });
      const r = await applyCallInfo({ workspaceId: ctx.workspaceId, prospectId: body.prospectId, info, userId: ctx.userId });
      if (!r) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
      Object.assign(out, r);
    }
    if (typeof body.callDetails === "string") {
      const r = await saveCallDetails({ workspaceId: ctx.workspaceId, prospectId: body.prospectId, details: body.callDetails });
      if (!r) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
      Object.assign(out, r);
    }
    if (body.followUpDays !== undefined) {
      const days = body.followUpDays === null ? null : Number(body.followUpDays);
      if (days !== null && !(Number.isInteger(days) && days >= 0 && days <= 365)) {
        return NextResponse.json({ error: "Délai de relance invalide (0 à 365 jours)" }, { status: 400 });
      }
      const r = await setFollowUp({ workspaceId: ctx.workspaceId, prospectId: body.prospectId, days, userId: ctx.userId });
      if (!r) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
      Object.assign(out, r);
    }
    if (typeof body.callFavorite === "boolean") {
      const r = await setCallFavorite({ workspaceId: ctx.workspaceId, prospectId: body.prospectId, favorite: body.callFavorite });
      if (!r) return NextResponse.json({ error: "Prospect introuvable" }, { status: 404 });
      Object.assign(out, r);
    }
    return NextResponse.json(out);
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
