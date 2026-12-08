// Follow-ups d'une campagne : seule source de vérité pour savoir quelles relances partent.
// Module pur (utilisable côté client et serveur).
//
// Campaign.followUps (tableau, jusqu'à 5) est la liste éditée dans Campagne → Message. Un follow-up
// ne part que s'il a un sujet ET un corps ; un brouillon incomplet est gardé mais jamais envoyé.
// Campaign.followUpSubject / followUpBody = ancien champ unique : dérivé du premier follow-up complet
// (null s'il n'y en a aucun), lu seulement pour les anciennes campagnes au tableau vide.

// Type (pas interface) : enregistrable tel quel dans la colonne JSON Campaign.followUps
export type FollowUpTemplate = {
  subject: string;
  body: string;
};

export const MAX_FOLLOW_UPS = 5;

export function isCompleteFollowUp(f: { subject?: string | null; body?: string | null } | null | undefined): boolean {
  return !!f?.subject?.trim() && !!f?.body?.trim();
}

/** Tableau reçu du navigateur → liste propre (chaînes seulement, 5 au plus), brouillons inclus. */
export function sanitizeFollowUps(raw: unknown): FollowUpTemplate[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_FOLLOW_UPS).map((fu) => {
    const f = (fu && typeof fu === "object" ? fu : {}) as { subject?: unknown; body?: unknown };
    return {
      subject: typeof f.subject === "string" ? f.subject : "",
      body: typeof f.body === "string" ? f.body : "",
    };
  });
}

/** Anciens champs uniques, gardés en phase avec le tableau : premier follow-up complet, sinon null. */
export function legacyFollowUpFields(followUps: FollowUpTemplate[]): { followUpSubject: string | null; followUpBody: string | null } {
  const first = followUps.find(isCompleteFollowUp);
  return { followUpSubject: first?.subject ?? null, followUpBody: first?.body ?? null };
}

/** Données enregistrées quand Campagne → Message est sauvegardé : la liste + les anciens champs en phase. */
export function followUpsUpdateData(raw: unknown) {
  const followUps = sanitizeFollowUps(raw);
  return { followUps, ...legacyFollowUpFields(followUps) };
}

/** Follow-ups qui partent vraiment, dans l'ordre. Liste vide = aucune relance pour cette campagne. */
export function campaignFollowUpTemplates(campaign: {
  followUps: unknown;
  followUpSubject: string | null;
  followUpBody: string | null;
}): FollowUpTemplate[] {
  const list = Array.isArray(campaign.followUps) ? sanitizeFollowUps(campaign.followUps) : [];
  if (list.length > 0) return list.filter(isCompleteFollowUp);
  // Anciennes campagnes : un seul follow-up dans les anciens champs, tableau jamais rempli
  const legacy = { subject: campaign.followUpSubject ?? "", body: campaign.followUpBody ?? "" };
  return isCompleteFollowUp(legacy) ? [legacy] : [];
}
