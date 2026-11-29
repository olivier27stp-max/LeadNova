// Numéros de téléphone pour le dialer (client et serveur).
// Seuls les numéros nord-américains (+1, plan NANP) sont acceptés : indicatif et central ne commencent ni par 0 ni par 1.
export const NANP_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

export const isNanpE164 = (n: string): boolean => NANP_E164.test(n);

/** « (514) 555-1234 poste 22 » → « +15145551234 » ; null si ce n'est pas un numéro +1 valide. */
export function toE164(raw: string): string | null {
  const trimmed = raw.trim();
  const main = trimmed.replace(/\s*(?:poste|post\.|ext\.?|extension|x|#).*$/i, "");
  const digits = main.replace(/\D/g, "");
  let e164: string | null = null;
  if (trimmed.startsWith("+") && !trimmed.startsWith("+1")) return null;
  if (digits.length === 10) e164 = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) e164 = `+${digits}`;
  return e164 && isNanpE164(e164) ? e164 : null;
}
