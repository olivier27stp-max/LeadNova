import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { applyCallInfo, isCallInfo, saveCallDetails } from "@/lib/call-info";

// PATCH /api/calls/prospect — { prospectId, callInfo?: FOLLOW_UP|DEMO_BOOKED|NOT_INTERESTED|CLOSED|null, callDetails?: string }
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
    return NextResponse.json(out);
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
