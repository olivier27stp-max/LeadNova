// Options du journal d'appels (partagées entre l'API et l'interface)

export const CALL_OUTCOMES = {
  NO_ANSWER: "Pas de réponse",
  VOICEMAIL: "Boîte vocale",
  WRONG_NUMBER: "Mauvais numéro",
  REFUSED: "Refus",
  CALLBACK: "Rappeler",
  CONNECTED: "Conversation",
  SETTING_BOOKED: "Setting call pris",
  DEMO_BOOKED: "Closing call pris",
} as const;

export const CALL_WHO = {
  OWNER: "Propriétaire",
  EMPLOYEE: "Employé",
  RECEPTIONIST: "Réceptionniste",
  UNKNOWN: "Inconnu",
} as const;

export const CURRENT_TOOLS = {
  JOBBER: "Jobber",
  HOUSECALL: "Housecall Pro",
  OTHER_CRM: "Autre CRM",
  GOOGLE_FORMS: "Formulaire Google / site",
  EXCEL: "Excel / Sheets",
  PAPER: "Papier / agenda",
  NONE: "Rien",
  OTHER: "Autre",
} as const;

export const OBJECTIONS = {
  NONE: "Aucune",
  PRICE: "Prix",
  TIMING: "Pas le bon moment",
  HAS_TOOL: "A déjà un outil",
  NO_NEED: "Pas besoin",
  OTHER: "Autre",
} as const;

// Étapes de vente : voir src/lib/sales-stages.ts (PIPELINE_STAGES)
export { SALES_STAGES } from "@/lib/sales-stages";

export const LOST_REASONS = {
  PRICE: "Prix",
  TIMING: "Timing",
  COMPETITOR: "A choisi un concurrent",
  NO_NEED: "Pas besoin",
  NO_RESPONSE: "Ne répond plus",
  OTHER: "Autre",
} as const;

/** Issues où on a vraiment parlé à quelqu'un (signal d'engagement) */
export const CONNECTED_OUTCOMES = new Set(["REFUSED", "CALLBACK", "CONNECTED", "SETTING_BOOKED", "DEMO_BOOKED"]);

// Page Appels, colonne « Info » (statut d'appel choisi à la main) et son effet sur le Pipeline
export const CALL_INFO = {
  FOLLOW_UP: "Follow up",
  DEMO_BOOKED: "Booked demo",
  NOT_INTERESTED: "Not interested",
  CLOSED: "Closed",
} as const;
export type CallInfo = keyof typeof CALL_INFO;

/** Étape du Pipeline posée par la colonne « Info » (Follow up : aucune) */
export const CALL_INFO_STAGE: Record<CallInfo, "DEMO_BOOKED" | "WON" | "LOST" | null> = {
  FOLLOW_UP: null,
  DEMO_BOOKED: "DEMO_BOOKED", // « Closing call prévu »
  CLOSED: "WON", // « Payant »
  NOT_INTERESTED: "LOST", // « Perdu »
};

/** Colonne « Appels » : le dernier appel a-t-il eu une réponse ? */
export const NO_ANSWER_OUTCOMES = ["NO_ANSWER", "VOICEMAIL"] as const;
