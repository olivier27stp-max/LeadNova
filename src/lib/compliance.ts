// LCAP (Loi canadienne anti-pourriel) : chaque courriel commercial doit contenir l'adresse postale
// de l'expéditeur. Module pur (utilisable côté client et serveur).

export interface PostalAddressFields {
  address?: string | null;
  city?: string | null;
  province?: string | null;
  postalCode?: string | null;
}

const LABELS: Record<keyof PostalAddressFields, string> = {
  address: "adresse",
  city: "ville",
  province: "province",
  postalCode: "code postal",
};

/** Champs manquants de l'adresse postale (Paramètres → Entreprise), en français. */
export function missingPostalAddressFields(company: PostalAddressFields | null | undefined): string[] {
  const c = company ?? {};
  return (Object.keys(LABELS) as Array<keyof PostalAddressFields>).filter((k) => !c[k]?.toString().trim()).map((k) => LABELS[k]);
}

export function postalAddressError(missing: string[]): string {
  return `Adresse postale de l'entreprise incomplète (LCAP) — manque : ${missing.join(", ")}. Remplissez Paramètres → Entreprise avant d'envoyer.`;
}
