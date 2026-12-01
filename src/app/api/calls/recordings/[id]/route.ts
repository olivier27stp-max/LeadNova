import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { fetchRecordingAudio } from "@/lib/call-recording";

export const dynamic = "force-dynamic";

/**
 * GET /api/calls/recordings/[id] — audio (MP3) d'un appel enregistré, pour un membre connecté du même espace de
 * travail. Aucun lien Twilio ni clé n'arrive au navigateur.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireWorkspaceContext();
    const { id } = await params;
    const audio = await fetchRecordingAudio(ctx.workspaceId, id, request.headers.get("range"));
    if (!audio.ok) return NextResponse.json({ error: audio.error }, { status: audio.status });
    return new Response(audio.body, { status: audio.status, headers: audio.headers });
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
