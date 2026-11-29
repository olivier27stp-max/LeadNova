import twilio from "twilio";
import { isNanpE164 } from "@/lib/phone";
import { forbiddenTwiml, readSignedTwilioRequest, sayAndHangup, twimlResponse } from "@/lib/twilio";

export const dynamic = "force-dynamic";

/**
 * Appel sortant du dialer (navigateur → prospect). Appelé par la TwiML App (TWILIO_TWIML_APP_SID) :
 *   POST https://leadnova.one/api/twilio/voice   (To = numéro composé, From = client:<id utilisateur>)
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

  const vr = new twilio.twiml.VoiceResponse();
  // answerOnBridge : le navigateur entend la sonnerie réelle et l'appel n'est « répondu » que quand le prospect décroche
  vr.dial({ callerId, answerOnBridge: true }).number(to);
  return twimlResponse(vr.toString());
}
