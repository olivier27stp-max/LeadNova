import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { getCallSettings, updateCallSettings, type CallSettings } from "@/lib/call-recording";
import { isWorkspaceAdmin } from "@/lib/slack-notifications";
import { logActivity } from "@/lib/activity";

export const dynamic = "force-dynamic";

// GET /api/calls/settings — { recording, recordingNotice, canEdit }
export async function GET() {
  try {
    const ctx = await requireWorkspaceContext();
    const settings = await getCallSettings(ctx.workspaceId);
    const canEdit = await isWorkspaceAdmin(ctx.userId, ctx.workspaceId);
    return NextResponse.json({ ...settings, canEdit });
  } catch (error) {
    return handleWorkspaceError(error);
  }
}

// PATCH /api/calls/settings — { recording?: boolean, recordingNotice?: boolean } (administrateurs seulement)
export async function PATCH(request: NextRequest) {
  try {
    const ctx = await requireWorkspaceContext();
    if (!(await isWorkspaceAdmin(ctx.userId, ctx.workspaceId))) {
      return NextResponse.json({ error: "Réservé aux administrateurs" }, { status: 403 });
    }
    const body = await request.json().catch(() => ({}));
    const patch: Partial<CallSettings> = {};
    if (typeof body.recording === "boolean") patch.recording = body.recording;
    if (typeof body.recordingNotice === "boolean") patch.recordingNotice = body.recordingNotice;
    if (!Object.keys(patch).length) return NextResponse.json({ error: "Aucun réglage valide" }, { status: 400 });

    const next = await updateCallSettings(ctx.workspaceId, patch);

    const parts = [
      patch.recording !== undefined ? `enregistrement ${patch.recording ? "activé" : "désactivé"}` : null,
      patch.recordingNotice !== undefined ? `annonce ${patch.recordingNotice ? "activée" : "désactivée"}` : null,
    ].filter(Boolean);
    await logActivity({
      action: "call_settings_updated",
      title: "Réglages des appels modifiés",
      details: parts.join(", "),
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      metadata: { ...patch },
    });
    return NextResponse.json(next);
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
