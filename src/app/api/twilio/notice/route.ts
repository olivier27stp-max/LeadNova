import twilio from "twilio";
import { forbiddenTwiml, readSignedTwilioRequest, twimlResponse } from "@/lib/twilio";

export const dynamic = "force-dynamic";

/**
 * Message dit au prospect quand il décroche, avant la mise en relation (attribut url de <Number>) :
 *   POST https://leadnova.one/api/twilio/notice
 * Seulement quand l'appel est enregistré et que l'annonce est activée (page Appels).
 */
export async function POST(request: Request) {
  const signed = await readSignedTwilioRequest(request, "/api/twilio/notice");
  if (!signed.ok) return forbiddenTwiml();
  const vr = new twilio.twiml.VoiceResponse();
  vr.say({ language: "fr-CA" }, "Cet appel peut être enregistré.");
  return twimlResponse(vr.toString());
}
