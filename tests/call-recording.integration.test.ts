/**
 * Enregistrement des appels du dialer (Twilio) : TwiML de l'appel sortant (enregistrement, annonce), avis de
 * Twilio (/api/twilio/recording), message d'annonce, fiche d'appel, réglages, audio servi par LeadNova.
 * Prisma simulé, signatures Twilio réelles (clé de test), réseau simulé pour l'audio.
 * Run with: npx tsx tests/call-recording.integration.test.ts
 */
import assert from "node:assert/strict";
import twilio from "twilio";
import { test, run } from "./helpers/harness";
import { installFakePrisma } from "./helpers/fake-prisma";
// Le client Prisma (src/lib/db.ts) lit globalThis.prisma au premier accès : remplacé ci-dessous avant toute requête
import { POST as voice } from "../src/app/api/twilio/voice/route";
import { POST as notice } from "../src/app/api/twilio/notice/route";
import { POST as recordingCallback } from "../src/app/api/twilio/recording/route";
import { callCard } from "../src/lib/call-info";
import { getCallSettings, updateCallSettings, fetchRecordingAudio, recordingMediaUrl, recordingSummaries } from "../src/lib/call-recording";

process.env.TWILIO_AUTH_TOKEN = "jeton-de-test";
process.env.TWILIO_PHONE_NUMBER = "+14385550000";
process.env.TWILIO_ACCOUNT_SID = `AC${"a".repeat(32)}`;
process.env.TWILIO_API_KEY_SID = `SK${"b".repeat(32)}`;
process.env.TWILIO_API_KEY_SECRET = "secret-de-test";

const db = installFakePrisma();
// Écriture des paramètres par section (UPDATE … data || patch) : simulée sur la table appSettings
const g = globalThis as unknown as { prisma: Record<string, unknown> };
g.prisma = new Proxy(db as unknown as Record<string, unknown>, {
  get(target, prop: string) {
    if (prop === "$queryRaw") {
      return async (_s: TemplateStringsArray, ...values: unknown[]) => {
        const row = (db._tables.appSettings ?? []).find((r) => r.workspaceId === values[values.length - 1]);
        if (!row) return [];
        row.data = { ...(row.data as object), ...JSON.parse(String(values[0])) };
        return [{ data: row.data }];
      };
    }
    return target[prop];
  },
});


const CALL = `CA${"1".repeat(32)}`;
const CALL2 = `CA${"2".repeat(32)}`;
const REC = `RE${"3".repeat(32)}`;

function reset() {
  for (const k of Object.keys(db._tables)) delete db._tables[k];
  db._tables.prospect = [
    { id: "p1", workspaceId: "ws", companyName: "Toitures Gagné", status: "CONTACTED" },
    { id: "pX", workspaceId: "autre", companyName: "Autre compte", status: "CONTACTED" },
  ];
  db._tables.workspaceMember = [
    { id: "m1", workspaceId: "ws", userId: "u1", role: "OWNER" },
    { id: "m2", workspaceId: "autre", userId: "u2", role: "OWNER" },
  ];
}
const recordings = () => db._tables.callRecording ?? [];

/** Requête comme Twilio l'envoie : signée contre l'URL publique, reçue sur l'URL interne */
function signed(path: string, params: Record<string, string>, signature?: string): Request {
  const sig = signature ?? twilio.getExpectedTwilioSignature("jeton-de-test", `https://leadnova.one${path}`, params);
  return new Request(`http://interne.railway${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sig },
    body: new URLSearchParams(params).toString(),
  });
}
const dial = (extra: Record<string, string> = {}) =>
  voice(signed("/api/twilio/voice", { CallSid: CALL, From: "client:u1", To: "+18195551234", ...extra }));

test("appel avec prospect : les deux voix enregistrées dès le décroché + annonce au prospect", async () => {
  reset();
  const res = await dial({ prospectId: "p1" });
  const xml = await res.text();
  assert.equal(res.status, 200);
  assert.match(xml, /record="record-from-answer-dual"/);
  assert.match(xml, /recordingStatusCallback="https:\/\/leadnova\.one\/api\/twilio\/recording"/);
  assert.match(xml, /recordingStatusCallbackEvent="completed absent"/);
  assert.match(xml, /<Number url="https:\/\/leadnova\.one\/api\/twilio\/notice">\+18195551234<\/Number>/);
  assert.match(xml, /callerId="\+14385550000"/);
  assert.equal(recordings().length, 1);
  assert.deepEqual(
    { ws: recordings()[0].workspaceId, p: recordings()[0].prospectId, u: recordings()[0].userId, sid: recordings()[0].callSid, to: recordings()[0].toNumber, st: recordings()[0].status },
    { ws: "ws", p: "p1", u: "u1", sid: CALL, to: "+18195551234", st: "PENDING" },
  );
});

test("annonce désactivée : enregistré, sans message au prospect", async () => {
  reset();
  db._tables.appSettings = [{ id: "s1", workspaceId: "ws", data: { calls: { recording: true, recordingNotice: false } } }];
  const xml = await (await dial({ prospectId: "p1" })).text();
  assert.match(xml, /record="record-from-answer-dual"/);
  assert.match(xml, /<Number>\+18195551234<\/Number>/);
  assert.doesNotMatch(xml, /notice/);
});

test("enregistrement désactivé : appel normal, aucune ligne", async () => {
  reset();
  db._tables.appSettings = [{ id: "s1", workspaceId: "ws", data: { calls: { recording: false, recordingNotice: true } } }];
  const xml = await (await dial({ prospectId: "p1" })).text();
  assert.doesNotMatch(xml, /record=/);
  assert.match(xml, /<Number>\+18195551234<\/Number>/);
  assert.equal(recordings().length, 0);
});

test("prospect d'un autre espace de travail : pas d'enregistrement (l'appel passe quand même)", async () => {
  reset();
  const xml = await (await dial({ prospectId: "pX" })).text();
  assert.doesNotMatch(xml, /record=/);
  assert.match(xml, /<Number>\+18195551234<\/Number>/);
  assert.equal(recordings().length, 0);
});

test("sans prospectId (page pas rechargée) ou prospect inconnu : appel sans enregistrement", async () => {
  reset();
  assert.doesNotMatch(await (await dial()).text(), /record=/);
  assert.doesNotMatch(await (await dial({ prospectId: "inconnu" })).text(), /record=/);
  assert.equal(recordings().length, 0);
});

test("requête renvoyée deux fois par Twilio : une seule ligne", async () => {
  reset();
  await dial({ prospectId: "p1" });
  await dial({ prospectId: "p1" });
  assert.equal(recordings().length, 1);
});

test("base en panne pendant la préparation : l'appel passe sans enregistrement", async () => {
  reset();
  db._failOnce["prospect.findUnique"] = new Error("connexion perdue");
  const res = await dial({ prospectId: "p1" });
  const xml = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(xml, /record=/);
  assert.match(xml, /<Number>\+18195551234<\/Number>/);
});

test("requêtes non signées ou mal signées : 403 (appel, annonce, avis)", async () => {
  reset();
  const params = { CallSid: CALL, From: "client:u1", To: "+18195551234", prospectId: "p1" };
  assert.equal((await voice(signed("/api/twilio/voice", params, "fausse"))).status, 403);
  // Signature valide pour une autre adresse : refusée
  const other = twilio.getExpectedTwilioSignature("jeton-de-test", "https://leadnova.one/api/twilio/voice", {});
  assert.equal((await notice(signed("/api/twilio/notice", {}, other))).status, 403);
  const cb = { CallSid: CALL, RecordingSid: REC, RecordingStatus: "completed", RecordingDuration: "42" };
  assert.equal((await recordingCallback(signed("/api/twilio/recording", cb, "fausse"))).status, 403);
  assert.equal(recordings().length, 0);
});

test("message d'annonce : « Cet appel peut être enregistré. » en français", async () => {
  const res = await notice(signed("/api/twilio/notice", { CallSid: `CA${"9".repeat(32)}` }));
  const xml = await res.text();
  assert.equal(res.status, 200);
  assert.match(xml, /<Say language="fr-CA">Cet appel peut être enregistré\.<\/Say>/);
  assert.doesNotMatch(xml, /Hangup/);
});

test("avis « completed » : enregistrement prêt, durée gardée ; 204", async () => {
  reset();
  await dial({ prospectId: "p1" });
  const res = await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingSid: REC, RecordingStatus: "completed", RecordingDuration: "42" }));
  assert.equal(res.status, 204);
  assert.deepEqual({ s: recordings()[0].status, r: recordings()[0].recordingSid, d: recordings()[0].durationSec }, { s: "COMPLETED", r: REC, d: 42 });
});

test("avis « absent » (personne n'a décroché) ; un « absent » tardif n'efface pas un enregistrement prêt", async () => {
  reset();
  await dial({ prospectId: "p1" });
  await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingStatus: "absent" }));
  assert.equal(recordings()[0].status, "ABSENT");

  reset();
  await dial({ prospectId: "p1" });
  await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingSid: REC, RecordingStatus: "completed", RecordingDuration: "7" }));
  await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingStatus: "absent" }));
  assert.equal(recordings()[0].status, "COMPLETED");
});

test("avis pour un appel inconnu ou mal formé : rien de modifié", async () => {
  reset();
  await dial({ prospectId: "p1" });
  assert.equal((await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL2, RecordingSid: REC, RecordingStatus: "completed" }))).status, 204);
  await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingSid: "../../autre", RecordingStatus: "completed" }));
  await recordingCallback(signed("/api/twilio/recording", { CallSid: "pas-un-sid", RecordingSid: REC, RecordingStatus: "completed" }));
  assert.equal(recordings()[0].status, "PENDING");
  assert.equal(recordings()[0].recordingSid, null);
});

test("avis : base en panne → 500 (Twilio réessaie)", async () => {
  reset();
  await dial({ prospectId: "p1" });
  db._failOnce["callRecording.updateMany"] = new Error("connexion perdue");
  const res = await recordingCallback(signed("/api/twilio/recording", { CallSid: CALL, RecordingSid: REC, RecordingStatus: "completed" }));
  assert.equal(res.status, 500);
});

test("fiche d'appel : seulement les enregistrements prêts du prospect, dans l'espace de travail", async () => {
  reset();
  db._tables.callRecording = [
    { id: "r1", workspaceId: "ws", prospectId: "p1", callSid: CALL, recordingSid: REC, status: "COMPLETED", durationSec: 42, createdAt: new Date("2026-11-30T10:00:00Z") },
    { id: "r2", workspaceId: "ws", prospectId: "p1", callSid: CALL2, recordingSid: null, status: "ABSENT", durationSec: null, createdAt: new Date("2026-11-30T11:00:00Z") },
    { id: "r3", workspaceId: "autre", prospectId: "p1", callSid: `CA${"4".repeat(32)}`, recordingSid: `RE${"4".repeat(32)}`, status: "COMPLETED", durationSec: 5, createdAt: new Date() },
  ];
  const card = await callCard("ws", "p1");
  assert.deepEqual(card!.recordings.map((r) => r.id), ["r1"]);
  assert.equal(await callCard("autre", "p1"), null);
});

test("colonne « Enregistrement » : nombre et plus récent par prospect, prêts seulement, dans l'espace de travail", async () => {
  reset();
  db._tables.prospect.push({ id: "p2", workspaceId: "ws", companyName: "Sans appel", status: "NEW" });
  db._tables.callRecording = [
    { id: "r1", workspaceId: "ws", prospectId: "p1", callSid: CALL, recordingSid: REC, status: "COMPLETED", durationSec: 42, createdAt: new Date("2026-11-30T10:00:00Z") },
    { id: "r2", workspaceId: "ws", prospectId: "p1", callSid: CALL2, recordingSid: `RE${"5".repeat(32)}`, status: "COMPLETED", durationSec: 95, createdAt: new Date("2026-12-01T10:00:00Z") },
    { id: "r3", workspaceId: "ws", prospectId: "p1", callSid: `CA${"6".repeat(32)}`, recordingSid: null, status: "PENDING", durationSec: null, createdAt: new Date("2026-12-01T11:00:00Z") },
    { id: "r4", workspaceId: "autre", prospectId: "p1", callSid: `CA${"7".repeat(32)}`, recordingSid: `RE${"7".repeat(32)}`, status: "COMPLETED", durationSec: 5, createdAt: new Date("2026-12-01T12:00:00Z") },
  ];
  const m = await recordingSummaries("ws", ["p1", "p2"]);
  assert.deepEqual(m.get("p1"), { count: 2, lastId: "r2", lastSec: 95 });
  assert.equal(m.has("p2"), false);
  assert.equal((await recordingSummaries("ws", [])).size, 0);
});

test("réglages : défaut = enregistrement + annonce ; modification d'une section sans toucher les autres", async () => {
  reset();
  assert.deepEqual(await getCallSettings("ws"), { recording: true, recordingNotice: true });
  // Pas encore de ligne : créée
  assert.deepEqual(await updateCallSettings("ws", { recordingNotice: false }), { recording: true, recordingNotice: false });
  assert.deepEqual(await getCallSettings("ws"), { recording: true, recordingNotice: false });
  // Ligne existante : seulement « calls » change
  db._tables.appSettings = [{ id: "s1", workspaceId: "ws", data: { email: { smtpUser: "x" }, calls: { recording: true, recordingNotice: true } } }];
  await updateCallSettings("ws", { recording: false });
  assert.deepEqual(db._tables.appSettings[0].data, { email: { smtpUser: "x" }, calls: { recording: false, recordingNotice: true } });
  // Valeurs invalides en base : défaut
  db._tables.appSettings[0].data = { calls: { recording: "oui" } };
  assert.deepEqual(await getCallSettings("ws"), { recording: true, recordingNotice: true });
});

// ── Audio servi par LeadNova (réseau simulé) ──
const realFetch = globalThis.fetch;
let fetched: { url: string; headers: Record<string, string> }[] = [];
let reply: () => Promise<Response> = async () => new Response("mp3", { status: 200, headers: { "Content-Length": "3" } });
function audioReset() {
  reset();
  db._tables.callRecording = [
    { id: "r1", workspaceId: "ws", prospectId: "p1", callSid: CALL, recordingSid: REC, status: "COMPLETED", durationSec: 42, createdAt: new Date() },
    { id: "r2", workspaceId: "ws", prospectId: "p1", callSid: CALL2, recordingSid: null, status: "PENDING", durationSec: null, createdAt: new Date() },
  ];
  fetched = [];
  reply = async () => new Response("mp3", { status: 200, headers: { "Content-Length": "3" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetched.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return reply();
  }) as typeof fetch;
}

test("audio : lu chez Twilio avec les clés du serveur, Range transmis", async () => {
  audioReset();
  reply = async () => new Response("mp", { status: 206, headers: { "Content-Length": "2", "Content-Range": "bytes 0-1/3" } });
  const a = await fetchRecordingAudio("ws", "r1", "bytes=0-1");
  assert.ok(a.ok);
  assert.equal(a.status, 206);
  assert.equal(a.headers.get("content-type"), "audio/mpeg");
  assert.equal(a.headers.get("content-range"), "bytes 0-1/3");
  assert.match(a.headers.get("cache-control") ?? "", /private/);
  assert.equal(fetched[0].url, `https://api.twilio.com/2010-04-01/Accounts/AC${"a".repeat(32)}/Recordings/${REC}.mp3`);
  assert.equal(fetched[0].headers.Authorization, `Basic ${Buffer.from(`SK${"b".repeat(32)}:secret-de-test`).toString("base64")}`);
  assert.equal(fetched[0].headers.Range, "bytes=0-1");
  assert.equal(await new Response(a.body).text(), "mp");
});

test("audio : autre espace de travail, pas prêt ou inconnu → 404 sans appel à Twilio", async () => {
  audioReset();
  for (const [ws, id] of [["autre", "r1"], ["ws", "r2"], ["ws", "nope"]]) {
    const a = await fetchRecordingAudio(ws, id, null);
    assert.deepEqual(a.ok ? null : a.status, 404);
  }
  assert.equal(fetched.length, 0);
});

test("audio : Range douteux ignoré ; Twilio en erreur → 502 ; clés absentes → 503", async () => {
  audioReset();
  await fetchRecordingAudio("ws", "r1", "bytes=0-1\r\nX-Evil: 1");
  assert.equal(fetched[0].headers.Range, undefined);
  reply = async () => new Response("non", { status: 404 });
  const a = await fetchRecordingAudio("ws", "r1", null);
  assert.equal(a.ok ? 0 : a.status, 502);
  reply = async () => { throw new TypeError("fetch failed"); };
  const b = await fetchRecordingAudio("ws", "r1", null);
  assert.equal(b.ok ? 0 : b.status, 502);
  const secret = process.env.TWILIO_API_KEY_SECRET;
  delete process.env.TWILIO_API_KEY_SECRET;
  try {
    const c = await fetchRecordingAudio("ws", "r1", null);
    assert.equal(c.ok ? 0 : c.status, 503);
  } finally {
    process.env.TWILIO_API_KEY_SECRET = secret;
  }
});

test("adresse Twilio : identifiants mal formés refusés", () => {
  assert.equal(recordingMediaUrl(`AC${"a".repeat(32)}`, "../RE"), null);
  assert.equal(recordingMediaUrl("AC123", REC), null);
  assert.ok(recordingMediaUrl(`AC${"a".repeat(32)}`, REC));
});

run("Enregistrement des appels").finally(() => { globalThis.fetch = realFetch; });
