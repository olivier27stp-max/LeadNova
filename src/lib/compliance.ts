// Adresse postale de l'expéditeur (LCAP, Loi canadienne anti-pourriel). Ajoutée au pied des courriels
// quand elle est complète. Elle n'est PAS obligatoire pour envoyer : décision d'Olivier (2026-12-07),
// tous les courriels partent sans adresse si elle est vide. Module pur (client et serveur).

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
