// Twilio (dialer de la page Appels) : validation des webhooks et réponses TwiML.
// Les identifiants viennent uniquement des variables d'environnement (Railway) ; ne jamais les logger.
import twilio from "twilio";

/**
 * URL publique utilisée par Twilio pour signer ses requêtes. Derrière Railway, request.url est l'URL
 * interne : la signature doit être vérifiée contre l'URL configurée chez Twilio.
 */
export const TWILIO_PUBLIC_BASE = "https://leadnova.one";

/** Lit le corps x-www-form-urlencoded et vérifie l'en-tête X-Twilio-Signature. */
export async function readSignedTwilioRequest(
  request: Request,
  path: string
): Promise<{ ok: true; params: Record<string, string> } | { ok: false }> {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    console.error("[twilio] TWILIO_AUTH_TOKEN manquant : requête refusée");
    return { ok: false };
  }
  const signature = request.headers.get("x-twilio-signature");
  if (!signature) return { ok: false };
  const params = Object.fromEntries(new URLSearchParams(await request.text()));
  const valid = twilio.validateRequest(authToken, signature, `${TWILIO_PUBLIC_BASE}${path}`, params);
  return valid ? { ok: true, params } : { ok: false };
}

export function twimlResponse(twiml: string, status = 200): Response {
  return new Response(twiml, {
    status,
    headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function forbiddenTwiml(): Response {
  return twimlResponse('<?xml version="1.0" encoding="UTF-8"?><Response/>', 403);
}

/** Message vocal puis fin d'appel (configuration manquante, numéro refusé). */
export function sayAndHangup(message: string): Response {
  const vr = new twilio.twiml.VoiceResponse();
  vr.say({ language: "fr-CA" }, message);
  vr.hangup();
  return twimlResponse(vr.toString());
}
