import twilio from "twilio";
import { forbiddenTwiml, readSignedTwilioRequest, sayAndHangup, twimlResponse } from "@/lib/twilio";

export const dynamic = "force-dynamic";

/**
 * Appel entrant sur le numéro Twilio (TWILIO_PHONE_NUMBER) → transféré au cellulaire (TWILIO_FORWARD_TO).
 *   POST https://leadnova.one/api/twilio/incoming
 * Le numéro de l'appelant est conservé comme afficheur sur le cellulaire.
 */
export async function POST(request: Request) {
  const signed = await readSignedTwilioRequest(request, "/api/twilio/incoming");
  if (!signed.ok) return forbiddenTwiml();

  const forwardTo = process.env.TWILIO_FORWARD_TO;
  if (!forwardTo) {
    console.error("[twilio] TWILIO_FORWARD_TO manquant : appel entrant non transféré");
    return sayAndHangup("Nous ne pouvons pas prendre votre appel pour le moment. Merci de rappeler plus tard.");
  }

  const vr = new twilio.twiml.VoiceResponse();
  vr.dial({ answerOnBridge: true }, forwardTo);
  return twimlResponse(vr.toString());
}
