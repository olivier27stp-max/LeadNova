// Recherches automatiques par métier : les noms de CATÉGORIES Google Maps (français du Québec + anglais).
// Pourquoi : Google classe les entreprises par catégorie (« Entrepreneur en toiture »), pas par les mots
// qu'on tape. Chercher la catégorie elle-même ramène des entreprises que « toiture Drummondville » ne montre pas.
// Mode économique : au plus MAX_AUTO_TERMS recherches ajoutées par ville, en tête de liste (les plus fortes).
import Anthropic from "@anthropic-ai/sdk";
import { prisma } from "./db";

export const MAX_AUTO_TERMS = 2;

function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Métier repéré dans les mots-clés (sous-chaînes sans accents) → catégories Google, la plus forte d'abord. */
const TRADES: Array<{ signals: string[]; categories: string[]; unless?: string[] }> = [
  { signals: ["toit", "couvreur", "bardeau", "roof", "membrane elastomere", "ferblant"], categories: ["Entrepreneur en toiture", "Couvreur", "Roofing contractor"] },
  { signals: ["vitre", "window clean", "window wash", "laveur de fenetre", "lavage de fenetre", "nettoyage de fenetre"], categories: ["Service de nettoyage de vitres", "Window cleaning service"] },
  { signals: ["lavage a pression", "lavage pression", "pressure wash", "power wash", "nettoyage haute pression"], categories: ["Service de nettoyage à pression", "Pressure washing service"] },
  { signals: ["gouttiere", "gutter", "eavestrough"], categories: ["Entrepreneur en gouttières", "Gutter cleaning service"] },
  { signals: ["paysag", "landscap", "pelouse", "gazon", "lawn"], categories: ["Paysagiste", "Landscaper"] },
  { signals: ["peintre", "peinture", "painter"], categories: ["Peintre", "Painter"], unless: ["auto", "carrosserie"] },
  { signals: ["plomb", "plumb"], categories: ["Plombier", "Plumber"] },
  { signals: ["electricien", "electrician", "electricite"], categories: ["Électricien", "Electrician"] },
  { signals: ["climatis", "thermopompe", "chauffage", "hvac", "ventilation"], categories: ["Entrepreneur en chauffage, ventilation et climatisation", "HVAC contractor"], unless: ["conduit"] },
  { signals: ["conduit", "duct"], categories: ["Service de nettoyage de conduits d'air", "Air duct cleaning service"] },
  { signals: ["entretien menager", "menage", "conciergerie", "janitor", "nettoyage commercial", "nettoyage residentiel", "cleaning service"], categories: ["Service de nettoyage", "Service d'entretien ménager", "Commercial cleaning service"] },
  { signals: ["deneig", "snow"], categories: ["Service de déneigement", "Snow removal service"] },
  { signals: ["pavage", "asphalt", "pave uni", "interlock", "paving"], categories: ["Entrepreneur en pavage", "Paving contractor"] },
  { signals: ["cloture", "fence"], categories: ["Entrepreneur en clôtures", "Fence contractor"] },
  { signals: ["revetement", "siding"], categories: ["Entrepreneur en revêtement extérieur", "Siding contractor"] },
  { signals: ["renovation", "remodel"], categories: ["Entrepreneur en rénovation", "Remodeler"] },
  { signals: ["extermin", "parasite", "pest"], categories: ["Service d'extermination", "Pest control service"] },
  { signals: ["excavation", "excavat"], categories: ["Entrepreneur en excavation", "Excavating contractor"] },
  // Google Maps en français classe les isolateurs « Entrepreneur en calorifugeage » (« Entrepreneur en isolation »
  // n'existe pas : vu sur toutes les fiches réelles, déc. 2026)
  { signals: ["isolation", "isolant", "insulation", "calorifug"], categories: ["Entrepreneur en calorifugeage", "Insulation contractor"] },
  { signals: ["macon", "brique", "mason"], categories: ["Maçon", "Mason"] },
  { signals: ["beton", "fondation", "concrete"], categories: ["Entrepreneur en béton", "Concrete contractor"] },
  { signals: ["piscine", "pool"], categories: ["Service d'entretien de piscines", "Pool cleaning service"] },
  { signals: ["elagage", "emondage", "abattage d'arbre", "arboricult", "tree service"], categories: ["Service d'élagage", "Tree service"] },
  { signals: ["esthetique auto", "detailing", "lave-auto", "lave auto"], categories: ["Service d'esthétique automobile", "Car detailing service"] },
  { signals: ["gestion immobili", "gestionnaire immobili", "property manag", "gestion locative"], categories: ["Société de gestion immobilière", "Property management company"] },
  { signals: ["demenag", "moving"], categories: ["Entreprise de déménagement", "Moving company"] },
  { signals: ["serrur", "locksmith"], categories: ["Serrurier", "Locksmith"] },
];

/**
 * Le signal commence un mot du mot-clé : « toit » trouve « toit plat » et « toiture », mais pas « entretoit »
 * (isolation d'entretoit → aurait ajouté « Entrepreneur en toiture » à une campagne d'isolation), ni « menage »
 * dans « déménagement ».
 */
function startsWord(keyword: string, signal: string): boolean {
  for (let i = keyword.indexOf(signal); i !== -1; i = keyword.indexOf(signal, i + 1)) {
    if (i === 0 || !/[a-z0-9]/.test(keyword[i - 1])) return true;
  }
  return false;
}

/** Catégories Google du dictionnaire pour ces mots-clés (sans celles déjà tapées). */
export function dictionaryCategories(keywords: string[]): string[] {
  const kws = keywords.map(fold);
  const out: string[] = [];
  for (const t of TRADES) {
    const hit = kws.some((k) => t.signals.some((s) => startsWord(k, s)) && !(t.unless ?? []).some((u) => k.includes(u)));
    if (!hit) continue;
    for (const c of t.categories) if (!out.some((o) => fold(o) === fold(c))) out.push(c);
  }
  return out.filter((c) => !kws.includes(fold(c)));
}

function keywordsHash(keywords: string[]): string {
  return [...new Set(keywords.map(fold))].sort().join("|").slice(0, 300);
}

/** Métier absent du dictionnaire : l'IA propose les catégories Google (une seule fois, gardé en mémoire). */
async function aiCategories(workspaceId: string | null, keywords: string[]): Promise<string[]> {
  if (!process.env.ANTHROPIC_API_KEY || keywords.length === 0) return [];
  const hash = keywordsHash(keywords);
  try {
    const row = await prisma.appSettings.findFirst({ where: { workspaceId }, select: { data: true } });
    const cache = ((row?.data as Record<string, unknown> | null)?.discoveryTermCache ?? {}) as Record<string, string[]>;
    if (Array.isArray(cache[hash])) return cache[hash];
  } catch { /* pas de cache : on demande */ }
  let terms: string[] = [];
  try {
    const client = new Anthropic();
    const msg = await client.messages.create({
      model: process.env.DISCOVERY_TERMS_MODEL || "claude-haiku-5-5",
      max_tokens: 200,
      messages: [{
        role: "user",
        content: `Mots-clés de prospection (entreprises au Québec) : ${keywords.join(", ")}.\nDonne les noms EXACTS des catégories Google Maps de ce métier : 2 en français du Québec (tels qu'affichés par Google Maps en français) puis 1 en anglais. Réponds seulement en JSON : {"categories": ["...", "...", "..."]}`,
      }],
    }, { timeout: 15_000 });
    const text = msg.content.map((b) => ("text" in b ? b.text : "")).join("");
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { categories?: unknown };
    terms = Array.isArray(parsed.categories) ? parsed.categories.filter((c): c is string => typeof c === "string" && c.length > 2 && c.length < 80).slice(0, 3) : [];
  } catch (error) {
    console.error("[discovery-terms] catégories IA non obtenues:", error instanceof Error ? error.message : error);
    return [];
  }
  try {
    await prisma.$executeRaw`
      UPDATE "app_settings"
      SET "data" = jsonb_set(COALESCE("data", '{}'::jsonb), '{discoveryTermCache}',
                   COALESCE("data"->'discoveryTermCache', '{}'::jsonb) || ${JSON.stringify({ [hash]: terms })}::jsonb)
      WHERE "workspaceId" IS NOT DISTINCT FROM ${workspaceId}::text`;
  } catch { /* cache non enregistré : redemandé la prochaine fois */ }
  return terms;
}

/**
 * Termes de recherche d'une découverte, dans l'ordre : catégories Google ajoutées (au plus MAX_AUTO_TERMS),
 * puis les mots-clés du Ciblage. Sans `auto` : seulement les mots-clés (comportement d'avant).
 */
export async function expandSearchTerms(workspaceId: string | null, keywords: string[], auto = true): Promise<{ terms: string[]; added: string[] }> {
  const userTerms = keywords.filter((k, i) => keywords.findIndex((x) => fold(x) === fold(k)) === i);
  if (!auto || userTerms.length === 0) return { terms: userTerms, added: [] };
  let cats = dictionaryCategories(userTerms);
  if (cats.length === 0) cats = (await aiCategories(workspaceId, userTerms)).filter((c) => !userTerms.some((k) => fold(k) === fold(c)));
  const added = cats.slice(0, MAX_AUTO_TERMS);
  return { terms: [...added, ...userTerms], added };
}
