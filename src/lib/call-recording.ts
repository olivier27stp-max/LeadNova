// Enregistrement des appels du dialer (Twilio).
//
// - Réglages par espace de travail (paramètres JSON, section « calls ») : recording (défaut : oui) et
//   recordingNotice (défaut : oui, « Cet appel peut être enregistré » dit au prospect quand il décroche).
// - Au départ d'un appel sortant (/api/twilio/voice) : une ligne call_recordings rattache l'appel (CallSid) au
//   prospect. Twilio enregistre les deux voix dès le décroché, puis prévient /api/twilio/recording, qui complète
//   la ligne (Twilio renvoie le CallSid de l'appel parent, celui reçu ici).
// - L'audio reste chez Twilio (accès protégé par les clés) : servi par /api/calls/recordings/[id] à un membre
//   connecté du même espace de travail. Jamais de lien Twilio ni de clé envoyés au navigateur.
import { prisma } from "@/lib/db";
import { writeSettingsSections } from "@/lib/app-settings";

export interface CallSettings {
  recording: boolean;
  recordingNotice: boolean;
}
export const DEFAULT_CALL_SETTINGS: CallSettings = { recording: true, recordingNotice: true };

export async function getCallSettings(workspaceId: string): Promise<CallSettings> {
  const row = await prisma.appSettings.findUnique({ where: { workspaceId }, select: { data: true } });
  const calls = ((row?.data as Record<string, unknown> | null)?.calls ?? {}) as Partial<CallSettings>;
  return {
    recording: typeof calls.recording === "boolean" ? calls.recording : DEFAULT_CALL_SETTINGS.recording,
    recordingNotice: typeof calls.recordingNotice === "boolean" ? calls.recordingNotice : DEFAULT_CALL_SETTINGS.recordingNotice,
  };
}

/** Enregistre les réglages d'appel de l'espace (section « calls » seulement ; les autres sections ne sont pas touchées). */
export async function updateCallSettings(workspaceId: string, patch: Partial<CallSettings>): Promise<CallSettings> {
  const next: CallSettings = { ...(await getCallSettings(workspaceId)), ...patch };
  const saved = await writeSettingsSections(workspaceId, { calls: next });
  if (!saved) {
    // Pas encore de ligne de paramètres : créée avec la section « calls » (les autres prennent leurs valeurs par défaut)
    await prisma.appSettings.upsert({
      where: { workspaceId },
      update: {},
      create: { workspaceId, data: { calls: next } as never },
    });
    // Ligne créée entre-temps par une autre requête : la section est écrite dedans
    await writeSettingsSections(workspaceId, { calls: next });
  }
  return next;
}

/**
 * Prépare l'enregistrement d'un appel sortant. Seulement pour un prospect d'un espace de travail dont
 * l'utilisateur est membre, et si l'enregistrement est activé pour cet espace. Renvoie null = appel sans
 * enregistrement (jamais d'échec d'appel à cause de l'enregistrement).
 */
export async function prepareRecording(o: { callSid?: string; userId: string; prospectId?: string; to: string }): Promise<{ notice: boolean } | null> {
  if (!o.callSid || !o.prospectId) return null;
  try {
    const p = await prisma.prospect.findUnique({ where: { id: o.prospectId }, select: { id: true, workspaceId: true } });
    if (!p?.workspaceId) return null;
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: p.workspaceId, userId: o.userId }, select: { userId: true } });
    if (!member) return null;
    const settings = await getCallSettings(p.workspaceId);
    if (!settings.recording) return null;
    // upsert : une requête de Twilio renvoyée deux fois ne crée pas deux lignes
    await prisma.callRecording.upsert({
      where: { callSid: o.callSid },
      create: { workspaceId: p.workspaceId, prospectId: p.id, userId: o.userId, callSid: o.callSid, toNumber: o.to },
      update: {},
    });
    return { notice: settings.recordingNotice };
  } catch (err) {
    console.error("[twilio] enregistrement non préparé (appel passé sans enregistrement) :", err instanceof Error ? err.message : err);
    return null;
  }
}

export interface RecordingSummary { count: number; lastId: string; lastSec: number | null }

/** Colonne « Enregistrement » de la page Appels : nombre d'enregistrements prêts et le plus récent, par prospect. */
export async function recordingSummaries(workspaceId: string, prospectIds: string[]): Promise<Map<string, RecordingSummary>> {
  const out = new Map<string, RecordingSummary>();
  if (!prospectIds.length) return out;
  const recs = await prisma.callRecording.findMany({
    where: { workspaceId, status: "COMPLETED", prospectId: { in: prospectIds } },
    orderBy: { createdAt: "desc" },
    select: { id: true, prospectId: true, durationSec: true },
  });
  for (const r of recs) {
    if (!r.prospectId) continue;
    const cur = out.get(r.prospectId);
    if (cur) cur.count++;
    else out.set(r.prospectId, { count: 1, lastId: r.id, lastSec: r.durationSec });
  }
  return out;
}

const RECORDING_SID = /^RE[0-9a-f]{32}$/;
const CALL_SID = /^CA[0-9a-f]{32}$/;

/** Avis de Twilio (recordingStatusCallback) : enregistrement prêt (completed) ou absent (personne n'a décroché). */
export async function saveRecordingStatus(params: Record<string, string>): Promise<boolean> {
  const callSid = params.CallSid ?? "";
  if (!CALL_SID.test(callSid)) return false;
  if (params.RecordingStatus === "completed") {
    const recordingSid = params.RecordingSid ?? "";
    if (!RECORDING_SID.test(recordingSid)) return false;
    const duration = parseInt(params.RecordingDuration ?? "", 10);
    const r = await prisma.callRecording.updateMany({
      where: { callSid },
      data: { recordingSid, status: "COMPLETED", durationSec: Number.isFinite(duration) ? duration : null },
    });
    return r.count > 0;
  }
  if (params.RecordingStatus === "absent") {
    const r = await prisma.callRecording.updateMany({ where: { callSid, status: "PENDING" }, data: { status: "ABSENT" } });
    return r.count > 0;
  }
  return false;
}

/** Adresse du fichier audio chez Twilio (MP3, les deux voix mélangées). null si l'identifiant n'a pas la bonne forme. */
export function recordingMediaUrl(accountSid: string, recordingSid: string): string | null {
  if (!RECORDING_SID.test(recordingSid) || !/^AC[0-9a-f]{32}$/.test(accountSid)) return null;
  return `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;
}

export type RecordingAudio =
  | { ok: true; status: 200 | 206; body: ReadableStream<Uint8Array>; headers: Headers }
  | { ok: false; status: 404 | 502 | 503 | 504; error: string };

/**
 * Audio d'un enregistrement de l'espace de travail, lu chez Twilio avec les clés API du serveur.
 * L'en-tête Range est transmis (avancer / reculer dans le lecteur). Délai de 15 s jusqu'aux en-têtes seulement.
 */
export async function fetchRecordingAudio(workspaceId: string, id: string, range: string | null): Promise<RecordingAudio> {
  const rec = await prisma.callRecording.findFirst({ where: { id, workspaceId, status: "COMPLETED" }, select: { recordingSid: true } });
  if (!rec?.recordingSid) return { ok: false, status: 404, error: "Enregistrement introuvable" };

  const keySid = process.env.TWILIO_API_KEY_SID ?? "";
  const keySecret = process.env.TWILIO_API_KEY_SECRET ?? "";
  const url = recordingMediaUrl(process.env.TWILIO_ACCOUNT_SID ?? "", rec.recordingSid);
  if (!url || !keySid || !keySecret) return { ok: false, status: 503, error: "Twilio n'est pas configuré" };

  const headers: Record<string, string> = { Authorization: `Basic ${Buffer.from(`${keySid}:${keySecret}`).toString("base64")}` };
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: ac.signal, redirect: "follow" });
  } catch (err) {
    const timeout = err instanceof Error && err.name === "AbortError";
    console.error("[twilio] audio d'enregistrement non lu :", timeout ? "délai dépassé" : err instanceof Error ? err.message : err);
    return timeout ? { ok: false, status: 504, error: "Twilio ne répond pas" } : { ok: false, status: 502, error: "Audio indisponible chez Twilio" };
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok || !res.body) {
    console.error(`[twilio] audio d'enregistrement non lu (HTTP ${res.status})`);
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: 502, error: "Audio indisponible chez Twilio" };
  }
  const out = new Headers({ "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=3600", "Accept-Ranges": "bytes" });
  for (const h of ["content-length", "content-range"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  return { ok: true, status: res.status === 206 ? 206 : 200, body: res.body, headers: out };
}
