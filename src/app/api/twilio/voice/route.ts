import twilio from "twilio";
import { isNanpE164 } from "@/lib/phone";
import { forbiddenTwiml, readSignedTwilioRequest, sayAndHangup, twimlResponse, TWILIO_PUBLIC_BASE } from "@/lib/twilio";
import { prepareRecording } from "@/lib/call-recording";

export const dynamic = "force-dynamic";

/**
 * Appel sortant du dialer (navigateur → prospect). Appelé par la TwiML App (TWILIO_TWIML_APP_SID) :
 *   POST https://leadnova.one/api/twilio/voice   (To = numéro composé, From = client:<id utilisateur>, prospectId)
 * Enregistrement (si activé pour l'espace du prospect) : les deux voix dès le décroché ; avis à /api/twilio/recording ;
 * message « Cet appel peut être enregistré » joué au prospect quand il décroche (/api/twilio/notice), si activé.
 */
export async function POST(request: Request) {
  const signed = await readSignedTwilioRequest(request, "/api/twilio/voice");
  if (!signed.ok) return forbiddenTwiml();
  const { params } = signed;

  // Seuls les appels partis du dialer (SDK navigateur) passent ici
  if (!params.From?.startsWith("client:")) return forbiddenTwiml();

  const to = (params.To ?? "").trim();
  if (!isNanpE164(to)) {
    return sayAndHangup("Ce numéro n'est pas accepté. Seuls les numéros du Canada et des États-Unis peuvent être composés.");
  }

  const callerId = process.env.TWILIO_PHONE_NUMBER;
  if (!callerId) {
    console.error("[twilio] TWILIO_PHONE_NUMBER manquant : appel sortant impossible");
    return sayAndHangup("Le dialer n'est pas configuré.");
  }

  const rec = await prepareRecording({ callSid: params.CallSid, userId: params.From.slice("client:".length), prospectId: params.prospectId, to });

  const vr = new twilio.twiml.VoiceResponse();
  // answerOnBridge : le navigateur entend la sonnerie réelle et l'appel n'est « répondu » que quand le prospect décroche
  // (pendant le message d'enregistrement, le navigateur entend encore la sonnerie)
  const dial = vr.dial({
    callerId,
    answerOnBridge: true,
    ...(rec ? {
      record: "record-from-answer-dual" as const,
      recordingStatusCallback: `${TWILIO_PUBLIC_BASE}/api/twilio/recording`,
      recordingStatusCallbackEvent: ["completed" as const, "absent" as const],
    } : {}),
  });
  if (rec?.notice) dial.number({ url: `${TWILIO_PUBLIC_BASE}/api/twilio/notice` }, to);
  else dial.number(to);
  return twimlResponse(vr.toString());
}
