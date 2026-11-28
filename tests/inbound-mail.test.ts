/**
 * Courriels entrants : Message-ID, rattachement des réponses, analyse des rebonds, adresse postale (LCAP).
 * Run with: npx tsx tests/inbound-mail.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import {
  generateMessageId,
  headerValue,
  isBounceMessage,
  matchBounce,
  matchReply,
  normalizeMessageId,
  parseBounce,
  parseMessageIdList,
  type SendRef,
} from "../src/lib/inbound-mail";
import { missingPostalAddressFields, postalAddressError } from "../src/lib/compliance";

const d = (s: string) => new Date(s);
const SENDS: SendRef[] = [
  { id: "a1", prospectId: "p1", campaignId: "c1", emailAccountId: "boxA", messageId: "<lume.1@essayerlume.com>", sentAt: d("2026-11-20T14:00:00Z"), prospectEmail: "jean@gestionjt.ca" },
  { id: "a2", prospectId: "p1", campaignId: "c2", emailAccountId: "boxB", messageId: "<lume.2@logiciellume.com>", sentAt: d("2026-11-24T14:00:00Z"), prospectEmail: "jean@gestionjt.ca" },
  { id: "a3", prospectId: "p2", campaignId: "c1", emailAccountId: "boxA", messageId: null, sentAt: d("2026-11-21T14:00:00Z"), prospectEmail: "info@roy.ca" },
  { id: "a4", prospectId: "p3", campaignId: "c1", emailAccountId: "boxA", messageId: null, sentAt: d("2026-11-21T15:00:00Z"), prospectEmail: "ventes@multi.ca" },
  { id: "a5", prospectId: "p4", campaignId: "c1", emailAccountId: "boxA", messageId: null, sentAt: d("2026-11-21T16:00:00Z"), prospectEmail: "admin@multi.ca" },
];
const REPLY_DATE = d("2026-11-26T10:00:00Z");

// ─── Message-ID ──────────────────────────────────────────

test("generateMessageId : unique, domaine de la boîte d'envoi", () => {
  const a = generateMessageId("olivier@essayerlume.com");
  const b = generateMessageId("olivier@essayerlume.com");
  assert.match(a, /^<lume\.[\w.]+@essayerlume\.com>$/);
  assert.notEqual(a, b);
});

test("normalizeMessageId / parseMessageIdList / headerValue (lignes repliées)", () => {
  assert.equal(normalizeMessageId(" <AbC@X.com> "), "abc@x.com");
  assert.deepEqual(parseMessageIdList("<a@x> \r\n <b@y>"), ["a@x", "b@y"]);
  const raw = "References: <a@x>\r\n <b@y>\r\nContent-Type: multipart/report;\r\n report-type=delivery-status\r\n";
  assert.equal(headerValue(raw, "References"), "<a@x> <b@y>");
  assert.match(headerValue(raw, "Content-Type")!, /delivery-status/);
});

// ─── Rattachement des réponses ───────────────────────────

test("In-Reply-To = Message-ID d'un envoi → cet envoi précis (campagne c2), pas les autres", () => {
  const m = matchReply({ inReplyTo: "<lume.2@logiciellume.com>", from: "jean@gestionjt.ca", date: REPLY_DATE, accountIds: ["boxB"] }, SENDS);
  assert.equal(m?.send.id, "a2");
  assert.equal(m?.send.campaignId, "c2");
  assert.equal(m?.matchedBy, "message-id");
});

test("References (In-Reply-To absent ou inconnu) → envoi d'origine", () => {
  const m = matchReply({ inReplyTo: "<inconnu@x>", references: ["autre@x", "lume.1@essayerlume.com"], from: "collegue@ailleurs.ca", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS);
  assert.equal(m?.send.id, "a1");
  assert.equal(m?.matchedBy, "message-id");
});

test("Message-ID prime sur l'expéditeur (réponse transférée par un collègue)", () => {
  const m = matchReply({ inReplyTo: "<lume.1@essayerlume.com>", from: "collegue@gmail.com", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS);
  assert.equal(m?.send.id, "a1");
});

test("dernier recours : adresse exacte, envoi de CETTE boîte seulement", () => {
  const boxA = matchReply({ from: "jean@gestionjt.ca", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS);
  assert.equal(boxA?.send.id, "a1", "boîte A → envoi de la boîte A, même si un envoi plus récent vient de B");
  assert.equal(boxA?.matchedBy, "sender");
  const boxB = matchReply({ from: "jean@gestionjt.ca", date: REPLY_DATE, accountIds: ["boxB"] }, SENDS);
  assert.equal(boxB?.send.id, "a2");
});

test("pas de rattachement à un envoi postérieur à la réponse", () => {
  const m = matchReply({ from: "jean@gestionjt.ca", date: d("2026-11-22T10:00:00Z"), accountIds: ["boxB"] }, SENDS);
  assert.equal(m, null);
});

test("domaine : seulement s'il ne correspond qu'à un prospect", () => {
  assert.equal(matchReply({ from: "direction@roy.ca", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS)?.send.id, "a3");
  assert.equal(matchReply({ from: "direction@multi.ca", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS), null, "2 prospects sur multi.ca : ambigu");
  assert.equal(matchReply({ from: "quelquun@gmail.com", date: REPLY_DATE, accountIds: ["boxA"] }, SENDS), null, "domaine gratuit");
});

// ─── Rebonds ─────────────────────────────────────────────

const DSN_HARD = [
  "From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
  "Message-ID: <rebond-123@google.com>",
  "Subject: Delivery Status Notification (Failure)",
  'Content-Type: multipart/report; report-type=delivery-status; boundary="x"',
  "X-Failed-Recipients: jean@gestionjt.ca",
  "",
  "--x",
  "Address not found. The email account that you tried to reach does not exist.",
  "--x",
  "Content-Type: message/delivery-status",
  "",
  "Final-Recipient: rfc822; jean@gestionjt.ca",
  "Action: failed",
  "Status: 5.1.1",
  "--x",
  "Content-Type: text/rfc822-headers",
  "",
  "From: Olivier <olivier@logiciellume.com>",
  "Message-ID: <lume.2@logiciellume.com>",
  "--x--",
].join("\r\n");

test("rebond définitif (5.1.1) : Message-ID d'origine, destinataire, pas l'ID du rebond lui-même", () => {
  const b = parseBounce(DSN_HARD);
  assert.equal(b.hard, true);
  assert.equal(b.originalMessageId, "lume.2@logiciellume.com");
  assert.deepEqual(b.failedRecipients, ["jean@gestionjt.ca"]);
  assert.equal(matchBounce(b, SENDS, ["boxB"])?.id, "a2");
});

test("rebond temporaire (4.2.2, boîte pleine) : pas définitif", () => {
  const raw = "From: postmaster@roy.ca\nSubject: Undelivered Mail\n\nAction: delayed\nStatus: 4.2.2\nFinal-Recipient: rfc822; info@roy.ca\nMailbox full";
  assert.equal(parseBounce(raw).hard, false);
});

test("rebond sans Message-ID : rattaché par destinataire dans la boîte", () => {
  const raw = "From: MAILER-DAEMON@roy.ca\nSubject: Undeliverable\n\n550 5.1.1 <info@roy.ca>: Recipient address rejected: User unknown";
  const b = parseBounce(raw);
  assert.equal(b.hard, true);
  assert.equal(matchBounce(b, SENDS, ["boxA"], raw.toLowerCase())?.id, "a3");
});

test("isBounceMessage : expéditeur, sujet ou multipart/report", () => {
  assert.equal(isBounceMessage("mailer-daemon@googlemail.com", "x"), true);
  assert.equal(isBounceMessage("x@y.ca", "Undeliverable: Lume"), true);
  assert.equal(isBounceMessage("x@y.ca", "Re: Lume", "multipart/report; report-type=delivery-status"), true);
  assert.equal(isBounceMessage("jean@gestionjt.ca", "Re: Lume"), false);
});

// ─── LCAP ────────────────────────────────────────────────

test("adresse postale : champs manquants nommés en français", () => {
  assert.deepEqual(missingPostalAddressFields({ address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4" }), []);
  assert.deepEqual(missingPostalAddressFields({ address: " ", city: "Montréal" }), ["adresse", "province", "code postal"]);
  assert.match(postalAddressError(["code postal"]), /LCAP.*code postal.*Paramètres → Entreprise/);
});

run("Courriels entrants : rattachement, rebonds, LCAP");
