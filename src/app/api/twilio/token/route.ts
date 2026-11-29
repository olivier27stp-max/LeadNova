import { NextResponse } from "next/server";
import twilio from "twilio";
import { getSessionUser } from "@/lib/session";

export const dynamic = "force-dynamic";

const TTL_SECONDS = 60 * 60; // 1 h ; le navigateur renouvelle avant l'expiration (tokenWillExpire)

/** Jeton d'accès Twilio Voice pour le dialer du navigateur — utilisateurs connectés seulement. */
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Non autorisé" }, { status: 401 });

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const apiKeySid = process.env.TWILIO_API_KEY_SID;
  const apiKeySecret = process.env.TWILIO_API_KEY_SECRET;
  const twimlAppSid = process.env.TWILIO_TWIML_APP_SID;
  if (!accountSid || !apiKeySid || !apiKeySecret || !twimlAppSid) {
    return NextResponse.json({ error: "Le dialer Twilio n'est pas configuré" }, { status: 503 });
  }

  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(accountSid, apiKeySid, apiKeySecret, { identity: user.id, ttl: TTL_SECONDS });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: twimlAppSid, incomingAllow: true }));

  return NextResponse.json(
    { token: token.toJwt(), identity: user.id, ttl: TTL_SECONDS },
    { headers: { "Cache-Control": "no-store" } }
  );
}
