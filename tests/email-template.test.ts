/**
 * Courriel sans logo : si aucun logo n'est défini (ou s'il est désactivé, ou introuvable), le pied
 * de courriel ne contient ni image de logo ni bloc vide, et aucune pièce jointe n'est ajoutée.
 * Run with: npx tsx tests/email-template.test.ts
 */
import assert from "node:assert/strict";
import { test, run } from "./helpers/harness";
import { wrapInEmailTemplate, getCampaignLogo, getLogoAttachment } from "../src/lib/email-template";

const INFO = { name: "Lume", phone: "514-555-0100", website: "lumecrm.ca", address: "123 rue Principale", city: "Montréal", province: "QC", postalCode: "H2X 1Y4", emailSignature: "Olivier" };

test("getCampaignLogo : aucun logo défini → null (plus de logo LeadNova par défaut)", () => {
  assert.equal(getCampaignLogo(undefined, true), null);
  assert.equal(getCampaignLogo("", true), null);
  assert.equal(getLogoAttachment(undefined), null);
});

test("getCampaignLogo : logo désactivé ou fichier introuvable → null", () => {
  assert.equal(getCampaignLogo("/vision-lavage-logo.png", false), null);
  assert.equal(getCampaignLogo("/n-existe-pas.png", true), null);
});

test("getCampaignLogo : logo activé et présent → pièce jointe CID", () => {
  const a = getCampaignLogo("/vision-lavage-logo.png", true) as { cid: string };
  assert.equal(a.cid, "company-logo");
});

test("sans logo : aucune <img>, aucun cid:, aucune ligne vide de logo", () => {
  const html = wrapInEmailTemplate("Bonjour Jean,\n\nUn mot rapide.", INFO, undefined, "https://x.test/u/1", false);
  assert.equal((html.match(/<img/gi) || []).length, 0, "aucune image");
  assert.ok(!html.includes("cid:company-logo"));
  // Pas de cellule vide : chaque <td> contient du texte ou un élément
  assert.equal((html.match(/<td[^>]*>\s*<\/td>/g) || []).length, 0, "aucun bloc vide");
  assert.ok(html.includes("H2X 1Y4"), "adresse postale (LCAP) toujours présente");
  assert.ok(html.includes("Se d&eacute;sabonner"));
});

test("avec logo : une seule image, référencée par cid:company-logo", () => {
  const html = wrapInEmailTemplate("Bonjour", INFO, undefined, undefined, true);
  assert.equal((html.match(/<img/gi) || []).length, 1);
  assert.ok(html.includes('src="cid:company-logo"'));
});

run("Gabarit de courriel : logo facultatif");
