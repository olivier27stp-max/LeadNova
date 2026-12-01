import { readSignedTwilioRequest } from "@/lib/twilio";
import { saveRecordingStatus } from "@/lib/call-recording";

export const dynamic = "force-dynamic";

/**
 * Avis de Twilio quand l'enregistrement d'un appel est prêt (ou absent : personne n'a décroché) :
 *   POST https://leadnova.one/api/twilio/recording   (recordingStatusCallback de <Dial>)
 */
export async function POST(request: Request) {
  const signed = await readSignedTwilioRequest(request, "/api/twilio/recording");
  if (!signed.ok) return new Response(null, { status: 403 });
  try {
    await saveRecordingStatus(signed.params);
    return new Response(null, { status: 204 });
  } catch (err) {
    console.error("[twilio] avis d'enregistrement non enregistré :", err instanceof Error ? err.message : err);
    return new Response(null, { status: 500 });
  }
}
