/**
 * Plafond de sécurité global (courriels / jour / espace de travail), seulement si DAILY_EMAIL_LIMIT est défini
 * ET dépasse 100. La vraie limite est la somme des paliers des boîtes d'envoi (sending-ramp).
 * Une ancienne valeur de 100 ou moins est ignorée (elle empêchait d'atteindre 120 / jour).
 */
export function dailyEmailCeiling(env: string | undefined = process.env.DAILY_EMAIL_LIMIT): number | null {
  const v = parseInt(env || "", 10);
  return Number.isFinite(v) && v > 100 ? v : null;
}

export const DAILY_DISCOVERY_LIMIT = Infinity;

export const EMAIL_DELAY_MIN_SECONDS = 120;
export const EMAIL_DELAY_MAX_SECONDS = 300;

export const COMPANY_INFO = {
  name: process.env.COMPANY_NAME || "",
  services: [
    "nettoyage de vitres",
    "nettoyage de gouttières",
    "lavage de surfaces extérieures",
  ],
  contactName: process.env.CONTACT_NAME || "Olivier",
  email: process.env.SMTP_FROM || "contact@freeleads.app",
};
