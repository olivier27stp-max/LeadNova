import fs from "fs";
import path from "path";
import { missingPostalAddressFields } from "./compliance";

// ─── Types ───────────────────────────────────────────────

export interface CompanyInfo {
  name?: string;
  email?: string;
  phone?: string;
  website?: string;
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  emailSignature?: string;
}

// ─── Helpers ─────────────────────────────────────────────

function getContactName(info: CompanyInfo): string {
  return info.emailSignature?.split("\n")[0]?.trim()
    || process.env.CONTACT_NAME
    || "";
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Nom légal : ajoute « Inc. » sauf si le nom porte déjà une forme juridique. */
function legalCompanyName(name: string): string {
  return /\b(inc|ltée|ltee|ltd|llc|corp|enr|s\.?e\.?n\.?c)\.?$/i.test(name.trim()) ? name : `${name} Inc.`;
}

/**
 * Adresse postale (LCAP) + pays — seulement si elle est complète (adresse, ville, province, code postal).
 * Incomplète → "" : pas de ligne « Canada » seule. (Envoi de campagne bloqué sans adresse complète ; un test part sans.)
 */
function postalAddressLine(info: CompanyInfo): string {
  if (missingPostalAddressFields(info).length > 0) return "";
  const cityLine = [info.city, [info.province, info.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [info.address, cityLine, info.country || "Canada"].filter(Boolean).join(", ");
}

/**
 * Wraps a plain-text email body in a professional HTML template.
 *
 * Signature format:
 *   Bonne journée,
 *
 *   {{contact_name}}
 *   {{company_name}}
 *   {{phone}}
 *
 *   ---
 *   {{contact_name}}
 *   {{company_name}} Inc.
 *   {{phone}} · {{website}}
 *   Canada
 *
 *   [Logo]
 *
 *   Se désabonner
 */
export function wrapInEmailTemplate(
  body: string,
  companyInfo?: CompanyInfo,
  trackingPixelUrl?: string,
  unsubscribeUrl?: string,
  logoEnabled?: boolean,
  trackLink?: (url: string) => string
): string {
  const info = companyInfo || {};
  const track = trackLink || ((u: string) => u);
  // Les adresses web écrites dans le message deviennent des liens suivis (clics)
  const linkify = (text: string) =>
    text.replace(/\b((?:https?:\/\/|www\.)[^\s<>"]+[^\s<>".,;:!?)])/g, (m) => {
      const href = m.startsWith("http") ? m : `https://${m}`;
      return `<a href="${escapeHtml(track(href))}" style="color:#2563eb;">${m}</a>`;
    });
  const htmlBody = body
    .split(/\n\n+/)
    .map((para) =>
      `<p style="margin:0 0 16px 0;line-height:1.6;">${linkify(para.trim()).replace(/\n/g, "<br>")}</p>`
    )
    .join("\n");

  const contactName = getContactName(info);
  const companyName = info.name || "";
  const phone = info.phone || "";
  const website = info.website || "";
  const websiteDisplay = website.replace(/^https?:\/\//, "");
  const websiteHref = website.startsWith("http") ? website : `https://${website}`;
  // Logo seulement s'il est réellement défini (voir getCampaignLogo) : sinon ni image ni bloc vide
  const showLogo = logoEnabled === true;

  // Signature courte (« Bonne journée, » + nom, entreprise, téléphone) : seulement si une signature
  // est définie dans Paramètres → Entreprise. Signature vide → rien n'est ajouté après le message.
  const hasSignature = !!info.emailSignature?.trim();

  // ── Greeting block ──
  const greetingHtml = hasSignature ? `
          <tr>
            <td style="padding:24px 40px 0 40px;color:#374151;font-size:14px;line-height:1.8;">
              Bonne journ&eacute;e,
            </td>
          </tr>` : "";

  // ── Short signature (name, company, phone) ──
  const shortSigLines: string[] = [];
  if (contactName) shortSigLines.push(`<strong style="color:#111827;">${escapeHtml(contactName)}</strong>`);
  if (companyName) shortSigLines.push(`<span style="color:#6b7280;">${escapeHtml(companyName)}</span>`);
  if (phone) shortSigLines.push(`<a href="tel:${escapeHtml(phone)}" style="color:#374151;text-decoration:none;">${escapeHtml(phone)}</a>`);

  const shortSigHtml = hasSignature && shortSigLines.length > 0
    ? `
          <tr>
            <td style="padding:8px 40px 0 40px;color:#374151;font-size:14px;line-height:1.8;">
              ${shortSigLines.join("<br>")}
            </td>
          </tr>`
    : "";

  // ── Full signature block (contact card) ──
  const fullSigLines: string[] = [];
  if (contactName) fullSigLines.push(`<strong style="color:#111827;font-size:13px;">${escapeHtml(contactName)}</strong>`);
  if (companyName) fullSigLines.push(`<span style="color:#6b7280;font-size:13px;">${escapeHtml(legalCompanyName(companyName))}</span>`);

  // Phone · Website on same line
  const contactParts: string[] = [];
  if (phone) contactParts.push(`<a href="tel:${escapeHtml(phone)}" style="color:#374151;text-decoration:none;font-size:12px;">${escapeHtml(phone)}</a>`);
  if (website) contactParts.push(`<a href="${escapeHtml(track(websiteHref))}" style="color:#2563eb;text-decoration:none;font-size:12px;">${escapeHtml(websiteDisplay)}</a>`);
  if (contactParts.length > 0) fullSigLines.push(contactParts.join(` <span style="color:#d1d5db;"> &middot; </span> `));

  // Adresse postale + pays (LCAP), seulement si complète
  const addressLine = postalAddressLine(info);
  if (addressLine) fullSigLines.push(`<span style="color:#9ca3af;font-size:12px;">${escapeHtml(addressLine)}</span>`);

  const fullSigHtml = fullSigLines.length > 0
    ? `
          <tr>
            <td style="padding:16px 40px 0 40px;color:#374151;font-size:13px;line-height:1.8;">
              ${fullSigLines.join("<br>")}
            </td>
          </tr>`
    : "";

  // ── Divider ── (seulement s'il sépare quelque chose : la carte de contact)
  const dividerHtml = fullSigLines.length === 0 ? "" : `
          <tr>
            <td style="padding:20px 40px 0 40px;">
              <hr style="border:none;border-top:1px solid #e5e7eb;margin:0;">
            </td>
          </tr>`;

  // ── Logo block ──
  const logoHtml = showLogo ? `
          <tr>
            <td style="padding:16px 40px 0 40px;text-align:center;">
              <img
                src="cid:company-logo"
                alt="${escapeHtml(companyName || "Logo")}"
                width="140"
                style="display:inline-block;max-width:140px;height:auto;border:0;outline:none;text-decoration:none;"
              />
            </td>
          </tr>` : "";

  // ── Unsubscribe ──
  const unsubHtml = unsubscribeUrl
    ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color:#9ca3af;text-decoration:underline;font-size:11px;">Se d&eacute;sabonner</a>`
    : `<a href="mailto:${escapeHtml(info.email || "")}?subject=D%C3%89SABONNER" style="color:#9ca3af;text-decoration:underline;font-size:11px;">Se d&eacute;sabonner</a>`;

  // ── Tracking pixel ──
  const pixelHtml = trackingPixelUrl
    ? `<img src="${escapeHtml(trackingPixelUrl)}" width="1" height="1" style="display:block;width:1px;height:1px;border:0;" alt="" />`
    : "";

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <style>
    @media (prefers-color-scheme: dark) {
      .email-card { background-color: #1f2937 !important; }
      .email-body { color: #f3f4f6 !important; }
    }
    @media only screen and (max-width: 620px) {
      .email-card { width: 100% !important; border-radius: 0 !important; }
      .email-cell { padding-left: 24px !important; padding-right: 24px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f5;">
    <tr>
      <td align="center" style="padding:32px 16px;">

        <!-- Email card -->
        <table class="email-card" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.08);">

          <!-- Body -->
          <tr>
            <td class="email-cell email-body" style="padding:40px 40px 16px 40px;color:#1a1a1a;font-size:15px;">
              ${htmlBody}
            </td>
          </tr>

          <!-- Greeting -->
          ${greetingHtml}

          <!-- Short signature -->
          ${shortSigHtml}

          <!-- Divider -->
          ${dividerHtml}

          <!-- Full signature card -->
          ${fullSigHtml}

          <!-- Logo -->
          ${logoHtml}

          <!-- Unsubscribe -->
          <tr>
            <td style="padding:24px 40px 32px 40px;text-align:center;">
              ${unsubHtml}
              ${pixelHtml}
            </td>
          </tr>

        </table>
        <!-- /Email card -->

      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Logo des courriels de campagne : pièce jointe CID seulement si le logo est activé, défini
 * et que son fichier existe. Sinon null → le courriel part sans aucune image de logo.
 */
export function getCampaignLogo(logoUrl?: string, logoEnabled?: boolean): object | null {
  if (!logoEnabled || !logoUrl) return null;
  return getLogoAttachment(logoUrl);
}

/**
 * Returns the logo as a nodemailer inline attachment (CID).
 * Uses logoUrl from settings (local path in /public). No logo defined → null (no default logo).
 */
export function getLogoAttachment(logoUrl?: string): object | null {
  try {
    const logoPath = resolveLogoPath(logoUrl);
    if (!logoPath || !fs.existsSync(logoPath)) return null;
    const ext = path.extname(logoPath).slice(1) || "png";
    return {
      filename: `logo.${ext}`,
      path: logoPath,
      cid: "company-logo",
    };
  } catch {
    return null;
  }
}

/**
 * Returns the logo as a base64 data URI string for embedding directly in HTML.
 * Used by providers that don't support CID attachments (e.g. Resend).
 */
export function getLogoBase64DataUri(logoUrl?: string): string | null {
  try {
    const logoPath = resolveLogoPath(logoUrl);
    if (!logoPath || !fs.existsSync(logoPath)) return null;
    const ext = path.extname(logoPath).slice(1) || "png";
    const mime = ext === "svg" ? "image/svg+xml" : `image/${ext}`;
    const data = fs.readFileSync(logoPath).toString("base64");
    return `data:${mime};base64,${data}`;
  } catch {
    return null;
  }
}

function resolveLogoPath(logoUrl?: string): string | null {
  if (logoUrl && logoUrl.startsWith("/") && !logoUrl.startsWith("//")) {
    return path.join(process.cwd(), "public", logoUrl.slice(1));
  }
  return null;
}

/**
 * Plain-text fallback footer.
 * Matches the HTML signature structure.
 */
export function getTextFooter(companyInfo?: CompanyInfo, unsubscribeUrl?: string): string {
  const info = companyInfo || {};
  const contactName = getContactName(info);
  const companyName = info.name || "";
  const phone = info.phone || "";
  const website = info.website?.replace(/^https?:\/\//, "") || "";
  const unsub = unsubscribeUrl
    ? `Se désabonner: ${unsubscribeUrl}`
    : "";

  // Signature courte : seulement si une signature est définie (même règle que le HTML)
  const blocks: string[] = [];
  if (info.emailSignature?.trim()) {
    const shortLines: string[] = ["Bonne journée,", ""];
    if (contactName) shortLines.push(contactName);
    if (companyName) shortLines.push(companyName);
    if (phone) shortLines.push(phone);
    blocks.push(shortLines.join("\n"));
  }

  // Carte de contact (adresse seulement si complète)
  const fullLines: string[] = [];
  if (contactName) fullLines.push(contactName);
  if (companyName) fullLines.push(legalCompanyName(companyName));
  const contactParts: string[] = [];
  if (phone) contactParts.push(phone);
  if (website) contactParts.push(website);
  if (contactParts.length > 0) fullLines.push(contactParts.join(" · "));
  const addressLine = postalAddressLine(info);
  if (addressLine) fullLines.push(addressLine);
  if (fullLines.length > 0) blocks.push(["---", ...fullLines].join("\n"));

  if (unsub) blocks.push(unsub);
  return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
}
