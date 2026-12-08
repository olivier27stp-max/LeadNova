import { untilCancelled, CancelledError } from "./cancellable";
import { prisma } from "./db";
import { calculateLeadScore } from "./lead-scoring";
import { Prisma } from "@/generated/prisma/client";
import { validateCompanyNames, localCleanCompanyName } from "./company-name-validation";
import { checkRelevanceBatch } from "./relevance-check";
import { locate, municipalityPopulation, neighbourMunicipalities, targetCityFor } from "./geo-qc";

// ─── Targeting settings loader ────────────────────────────
export interface TargetingSettings {
  keywords: string[];
  blockedKeywords: string[];
  cities: string[];
  searchQueries: string[];
  region: string;
  minReviews?: number;
  maxReviews?: number;
  /** Âge voulu de l'entreprise (année d'immatriculation) : lt3 | gte3 | lt5 | gte5 | gte10 ; vide = tous */
  companyAge?: string;
  /** Recherches Google Maps par ville (défaut 20) */
  maxQueriesPerCity?: number;
  /** Ajouter les catégories Google du métier aux mots-clés (défaut oui) */
  autoTerms?: boolean;
  /** Municipalités voisines + pages suivantes (défaut oui ; non = recherche la moins chère) */
  wideSearch?: boolean;
}

export const COMPANY_AGE_VALUES = ["lt3", "gte3", "lt5", "gte5", "gte10"] as const;

/** Une entrée collée « Montréal, Québec, Laval » devient trois entrées (sinon Google cherche une seule ville géante). */
export function splitCommaList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    for (const part of v.split(/[,;\n]/)) {
      const t = part.trim();
      if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return out;
}

export async function loadTargetingSettings(workspaceId?: string | null): Promise<TargetingSettings> {
  const empty: TargetingSettings = { keywords: [], blockedKeywords: [], cities: [], searchQueries: [], region: "CA" };
  try {
    const where = workspaceId ? { workspaceId } : { workspaceId: null };
    const row = await prisma.appSettings.findFirst({ where, select: { data: true } });
    if (!row?.data || typeof row.data !== "object") return empty;
    const data = row.data as Record<string, unknown>;
    const targeting = data.targeting as Record<string, unknown> | undefined;
    if (!targeting) return empty;
    return {
      keywords: splitCommaList(targeting.keywords),
      // « remplacement de vitres / thermos » → deux expressions bloquées
      blockedKeywords: splitCommaList(targeting.blockedKeywords)
        .flatMap((k) => k.split("/"))
        .map((k) => k.trim().toLowerCase())
        .filter((k, i, arr) => k !== "" && arr.indexOf(k) === i),
      cities: splitCommaList(targeting.cities),
      searchQueries: Array.isArray(targeting.searchQueries) ? (targeting.searchQueries as string[]).filter(Boolean) : [],
      region: typeof targeting.region === "string" ? (targeting.region as string) : "CA",
      minReviews: typeof targeting.minReviews === "number" ? targeting.minReviews : undefined,
      maxReviews: typeof targeting.maxReviews === "number" ? targeting.maxReviews : undefined,
      companyAge: (COMPANY_AGE_VALUES as readonly string[]).includes(targeting.companyAge as string) ? (targeting.companyAge as string) : undefined,
      maxQueriesPerCity: clampQueriesPerCity(targeting.maxQueriesPerCity),
      autoTerms: targeting.autoTerms !== false,
      wideSearch: targeting.wideSearch !== false,
    };
  } catch {
    return empty;
  }
}

/** Nombre de recherches Google Maps par ville (Paramètres → Ciblage). Défaut 20, entre 1 et 50. */
export const DEFAULT_QUERIES_PER_CITY = 20;
function clampQueriesPerCity(value: unknown): number {
  const n = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_QUERIES_PER_CITY;
  return Math.min(50, Math.max(1, Math.round(n)));
}

/** Une recherche déjà faite depuis moins de REPEAT_DAYS jours n'est pas relancée (mêmes résultats, payés deux fois). */
export const QUERY_REPEAT_DAYS = 30;
export function queryKey(query: string): string {
  return foldText(query).replace(/\s+/g, " ").trim();
}

export interface QueryMemory {
  /** Recherche faite il y a moins de 30 jours → prospects qu'elle avait apportés (réutilisés sans repayer) */
  recent: Map<string, string[]>;
}

/**
 * Mémoire des recherches (table discovery_queries). Elle est écrite APRÈS l'enregistrement des résultats
 * (rememberCityQueries) : une découverte arrêtée, plantée ou redéployée ne bloque plus aucune recherche.
 */
export async function loadQueryMemory(workspaceId: string, now: Date = new Date()): Promise<QueryMemory> {
  const recent = new Map<string, string[]>();
  // Pas de try/catch : sans mémoire, la ville repaierait toutes ses recherches ; mieux vaut la réessayer
  const rows = await prisma.discoveryQuery.findMany({
    where: { workspaceId, lastRunAt: { gte: new Date(now.getTime() - QUERY_REPEAT_DAYS * 86400000) } },
    select: { queryKey: true, prospectIds: true },
  });
  for (const r of rows) recent.set(r.queryKey, Array.isArray(r.prospectIds) ? (r.prospectIds as string[]) : []);
  return { recent };
}

/** Enregistre les recherches d'une ville une fois ses résultats enregistrés (avec ce qu'elles ont apporté). */
export async function rememberCityQueries(workspaceId: string, city: string, perQuery: { query: string; received: number; keptIds: string[] }[], now: Date = new Date()) {
  for (const q of perQuery) {
    // Réponse vide : pas mémorisée (la prochaine découverte la retente)
    if (q.received === 0) continue;
    const key = queryKey(q.query);
    const data = { query: q.query, city, lastRunAt: now, received: q.received, kept: q.keptIds.length, prospectIds: q.keptIds.slice(0, 300) };
    try {
      await prisma.discoveryQuery.upsert({
        where: { workspaceId_queryKey: { workspaceId, queryKey: key } },
        update: data,
        create: { workspaceId, queryKey: key, ...data },
      });
    } catch (error) {
      console.error("[discovery] mémoire de la recherche non enregistrée:", error instanceof Error ? error.message : error);
    }
  }
}

/** Oublie les recherches faites (bouton « Refaire toutes les recherches »). */
export async function clearQueryLog(workspaceId: string | null | undefined) {
  if (workspaceId) await prisma.discoveryQuery.deleteMany({ where: { workspaceId } });
  // Ancienne mémoire (app_settings.data.discoveryQueryLog), plus lue mais effacée aussi
  await prisma.$executeRaw`
    UPDATE "app_settings" SET "data" = COALESCE("data", '{}'::jsonb) - 'discoveryQueryLog'
    WHERE "workspaceId" IS NOT DISTINCT FROM ${workspaceId ?? null}::text`;
}

/** Minuscules sans accents : « Fenêtres » et « fenetres » se comparent pareil. */
function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Mot ou expression entière (« auto » trouve « Lave-Auto » mais pas « Autonome »). */
export function containsWholePhrase(text: string, phrase: string): boolean {
  const p = foldText(phrase).trim();
  if (!p) return false;
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(foldText(text));
}

/** Mots bloqués de l'utilisateur : nom + catégorie principale seulement, mot ou expression entière. */
export function matchesBlockedKeyword(text: string, blockedKeywords: string[]): boolean {
  if (blockedKeywords.length === 0) return false;
  return blockedKeywords.some((bk) => containsWholePhrase(text, bk));
}

// ─── Relevance filtering ─────────────────────────────────
// Detects when a Google result is from a completely different industry
// even though it shares a keyword (e.g. "vitres" → window cleaning vs auto glass)

// Map of search terms → unrelated industry indicators in company name/address
// Comparaison par mot entier (sans accents) sur le nom + la catégorie principale seulement.
// `unless` : si le nom ou la catégorie contient un de ces mots, la règle ne s'applique pas.
const INDUSTRY_EXCLUSIONS: Array<{ keywords: string[]; exclude: string[]; unless?: string[] }> = [
  // Window cleaning ≠ auto glass / tinting / detailing
  { keywords: ["lavage de vitres", "nettoyage de vitres", "lavage de fenêtres", "nettoyage de fenêtres", "laveur de vitres", "vitres résidentielles", "vitres commerciales", "window cleaning", "window washing"],
    exclude: ["auto", "autos", "automobile", "pare-brise", "windshield", "carrosserie", "car wash", "teinte", "teintage", "teinture", "vitres teintées", "tint", "tinting", "esthétique", "detailing", "pellicule", "film", "wrapping", "wrap"] },
  // Pressure washing ≠ car wash
  { keywords: ["lavage à pression", "lavage pression"],
    exclude: ["auto", "automobile", "car wash", "lave-auto"] },
  // Building cleaning ≠ duct cleaning, chimney
  { keywords: ["nettoyage", "entretien ménager", "femme de ménage"],
    exclude: ["conduit", "ventilation", "cheminée", "ramonage", "fosse septique", "drain"] },
  // Landscaping ≠ snow removal only companies
  { keywords: ["aménagement paysager", "paysagiste"],
    exclude: ["déneigement", "excavation", "asphalte"] },
  // Plumbing ≠ HVAC
  { keywords: ["plombier", "plomberie"],
    exclude: ["climatisation", "chauffage", "thermopompe", "hvac"] },
  // Painting ≠ auto painting
  { keywords: ["peinture", "peintre"],
    exclude: ["auto", "automobile", "carrosserie", "débosselage"] },
  // Roofing ≠ solar panels
  { keywords: ["toiture", "couvreur"],
    exclude: ["solaire", "solar", "panneau"] },
  // Window washing ≠ window installation (un laveur de vitres / fenêtres n'est jamais exclu par cette règle)
  { keywords: ["lavage de vitres", "nettoyage de vitres", "lavage de fenêtres", "nettoyage de fenêtres", "laveur de vitres"],
    exclude: ["installation", "remplacement", "portes et fenêtres", "porte et fenêtre", "vitrerie", "vitrier"],
    unless: ["lavage", "nettoyage", "laveur", "laveurs", "window cleaning", "window cleaner", "window washing"] },
];

/** Mots trop génériques pour prouver un métier (« entrepreneur », « service »…), ignorés dans les filtres. */
export const GENERIC_TRADE_WORDS = ["entrepreneur", "entrepreneurs", "entreprise", "entreprises", "service", "services", "contractor", "contractors", "company", "general", "generaux", "societe", "inc"];

/** Check if a result is irrelevant based on the search keyword vs company name/category/website mismatch */
export function isIrrelevantResult(companyName: string, searchKeyword: string, googleCategory?: string, website?: string, mainCategory?: string, targetKeywords: string[] = []): boolean {
  const nameLower = companyName.toLowerCase();
  const kwLower = searchKeyword.toLowerCase();
  const catLower = (googleCategory || "").toLowerCase();
  // Include website URL in checks — domain often reveals the real business type
  // e.g. "teintetatiop-esthetiqueauto.fr" contains "esthetique" and "auto"
  const siteLower = (website || "").toLowerCase().replace(/https?:\/\//, "").replace(/www\./, "");

  // Rule-based exclusions : nom + catégorie principale seulement (pas les sous-catégories ni le domaine),
  // par mot entier — « Lavage de Fenêtres Martin » n'est plus exclu à cause de « fenêtre »
  const ruleText = `${companyName} ${mainCategory || ""}`;
  const kwFolded = foldText(searchKeyword);
  for (const rule of INDUSTRY_EXCLUSIONS) {
    const keywordMatches = rule.keywords.some((k) => kwFolded.includes(foldText(k)));
    if (!keywordMatches) continue;
    if (rule.unless?.some((u) => containsWholePhrase(ruleText, u))) continue;
    if (rule.exclude.some((ex) => containsWholePhrase(ruleText, ex))) {
      return true;
    }
  }

  // ─── Generic keyword-vs-category relevance check ───
  // If we have a Google category, check if it's completely unrelated to the search keyword.
  // Extract core service words from the keyword (remove city names and common words)
  if (catLower && catLower.length > 2) {
    // Mots génériques des catégories ajoutées (« Entrepreneur en toiture ») : ils ne prouvent pas le métier
    const STOP_WORDS = new Set(["de", "du", "des", "le", "la", "les", "et", "en", "à", "au", "aux", "un", "une", "près", "région", "the", "and", "in", "of", "for", ...GENERIC_TRADE_WORDS]);
    // Mots de la recherche ET de tous les mots-clés du Ciblage : un « Couvreur » trouvé par la
    // recherche « toit plat » est pertinent si « couvreur » fait partie des mots-clés. Sans accents.
    const kwWords = [kwLower, ...targetKeywords.map((k) => k.toLowerCase())]
      .flatMap((k) => k.split(/[\s,]+/))
      .map(foldText)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w) && !["pres", "region"].includes(w));
    const catF = foldText(catLower), nameF = foldText(nameLower), siteF = foldText(siteLower);

    // Check if at least one keyword word appears in the category, company name, or website
    const hasRelevantMatch = kwWords.some((w) =>
      catF.includes(w) || nameF.includes(w) || siteF.includes(w)
    );

    // If no keyword word matches the category or name, it's likely irrelevant
    // BUT only if the category itself seems unrelated (not a generic category)
    const GENERIC_CATEGORIES = ["business", "entreprise", "company", "service", "contractor", "entrepreneur"];
    const isGenericCategory = GENERIC_CATEGORIES.some((g) => catLower.includes(g));

    if (!hasRelevantMatch && !isGenericCategory) {
      return true;
    }
  }

  return false;
}

// ─── City name normalization (merge variants) ────────────
const CITY_CANONICAL: Record<string, string> = {
  "montreal": "Montréal",
  "montréal": "Montréal",
  "quebec": "Québec",
  "québec": "Québec",
  "quebec city": "Québec",
  "trois-rivieres": "Trois-Rivières",
  "trois-rivières": "Trois-Rivières",
  "trois rivieres": "Trois-Rivières",
  "trois rivières": "Trois-Rivières",
  "drummondville": "Drummondville",
  "sherbrooke": "Sherbrooke",
  "granby": "Granby",
  "laval": "Laval",
  "gatineau": "Gatineau",
  "longueuil": "Longueuil",
  "levis": "Lévis",
  "lévis": "Lévis",
  "saguenay": "Saguenay",
  "saint-hyacinthe": "Saint-Hyacinthe",
  "saint-jean-sur-richelieu": "Saint-Jean-sur-Richelieu",
  "saint-jerome": "Saint-Jérôme",
  "saint-jérôme": "Saint-Jérôme",
  "rimouski": "Rimouski",
  "shawinigan": "Shawinigan",
  "repentigny": "Repentigny",
  "brossard": "Brossard",
  "terrebonne": "Terrebonne",
  "blainville": "Blainville",
  "mirabel": "Mirabel",
  "joliette": "Joliette",
  "victoriaville": "Victoriaville",
  "sorel-tracy": "Sorel-Tracy",
  "magog": "Magog",
  "val-d'or": "Val-d'Or",
  "rouyn-noranda": "Rouyn-Noranda",
  "alma": "Alma",
  "riviere-du-loup": "Rivière-du-Loup",
  "rivière-du-loup": "Rivière-du-Loup",
  "baie-comeau": "Baie-Comeau",
  "sept-iles": "Sept-Îles",
  "sept-îles": "Sept-Îles",
  "thetford mines": "Thetford Mines",
  "saint-georges": "Saint-Georges",
  "cowansville": "Cowansville",
};

function normalizeCityName(city: string): string {
  const lower = city.toLowerCase().trim();
  return CITY_CANONICAL[lower] || city.trim();
}

export interface SearchResult {
  companyName: string;
  website?: string;
  address?: string;
  phone?: string;
  googleMapsUrl?: string;
  city: string;
  industry: string;
  source: string;
  reviewCount?: number;
  googleCategory?: string; // Google Maps business category (e.g. "Siding contractor")
  mainCategory?: string; // catégorie principale seulement (sans les sous-catégories)
  placeId?: string; // identifiant Google Maps (dédoublonnage sûr)
  searchCity?: string; // ville ciblée à laquelle l'entreprise est rattachée
  province?: string; // province du code postal (QC, ON…) ; absente pour une entreprise « zone desservie »
  country?: string; // code pays Google (CA, US…)
  _searchQuery?: string; // internal: the query that found this result
  _queries?: string[]; // toutes les recherches qui l'ont ramenée
  _rank?: number; // position dans la recherche (1 = premier résultat)
}

/** Clé ou crédits Outscraper refusés : toute la découverte s'arrête proprement (inutile de payer chaque ville pour une erreur). */
export class DiscoveryQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryQuotaError";
  }
}

// ─── Google Places API (New) ────────────

interface PlacesResult {
  displayName?: { text: string };
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  userRatingCount?: number;
}

// Coordinates of QC cities for locationBias (lat, lng, radiusMeters)
// Radius of 30km covers surrounding towns (ex: Wickham for Drummondville)
const CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  "montréal": { lat: 45.5017, lng: -73.5673 },
  "québec": { lat: 46.8139, lng: -71.2080 },
  "laval": { lat: 45.6066, lng: -73.7124 },
  "gatineau": { lat: 45.4765, lng: -75.7013 },
  "longueuil": { lat: 45.5312, lng: -73.5185 },
  "sherbrooke": { lat: 45.4042, lng: -71.8929 },
  "lévis": { lat: 46.8032, lng: -71.1780 },
  "trois-rivières": { lat: 46.3432, lng: -72.5419 },
  "saguenay": { lat: 48.4280, lng: -71.0686 },
  "terrebonne": { lat: 45.6960, lng: -73.6474 },
  "saint-jean-sur-richelieu": { lat: 45.3073, lng: -73.2629 },
  "repentigny": { lat: 45.7422, lng: -73.4499 },
  "brossard": { lat: 45.4584, lng: -73.4551 },
  "drummondville": { lat: 45.8838, lng: -72.4843 },
  "saint-jérôme": { lat: 45.7804, lng: -74.0036 },
  "granby": { lat: 45.4000, lng: -72.7333 },
  "blainville": { lat: 45.6704, lng: -73.8813 },
  "mirabel": { lat: 45.6501, lng: -74.0826 },
  "shawinigan": { lat: 46.5500, lng: -72.7500 },
  "saint-hyacinthe": { lat: 45.6307, lng: -72.9571 },
  "rimouski": { lat: 48.4490, lng: -68.5234 },
  "victoriaville": { lat: 46.0500, lng: -71.9667 },
  "sorel-tracy": { lat: 46.0333, lng: -73.1167 },
  "joliette": { lat: 46.0167, lng: -73.4333 },
  "magog": { lat: 45.2667, lng: -72.1500 },
  "val-d'or": { lat: 48.1000, lng: -77.7833 },
  "rouyn-noranda": { lat: 48.2333, lng: -79.0167 },
  "alma": { lat: 48.5500, lng: -71.6500 },
  "rivière-du-loup": { lat: 47.8333, lng: -69.5333 },
  "baie-comeau": { lat: 49.2167, lng: -68.1500 },
  "sept-îles": { lat: 50.2167, lng: -66.3833 },
  "thetford mines": { lat: 46.1000, lng: -71.3000 },
  "saint-georges": { lat: 46.1167, lng: -70.6667 },
  "cowansville": { lat: 45.2000, lng: -72.7500 },
};

function getCityCoords(city: string): { lat: number; lng: number } | null {
  const key = city.toLowerCase().trim();
  // Direct match
  if (CITY_COORDS[key]) return CITY_COORDS[key];
  // Try canonical name
  const canonical = CITY_CANONICAL[key];
  if (canonical) return CITY_COORDS[canonical.toLowerCase()] || null;
  return null;
}

const SEARCH_RADIUS_METERS = 30000; // 30km — covers surrounding towns
/** Résultats demandés à Outscraper par recherche (chacun est facturé). Au-delà de 20, surtout des
 *  entreprises loin de la ville ou hors sujet. */
const OUTSCRAPER_RESULTS_PER_QUERY = 20;
const MAX_PLACES_PAGES = 3; // 3 × 20 = 60 résultats max par requête (limite de Google)

/** Ajoute « , Québec » (région CA) sauf si la requête nomme déjà Québec / QC — sinon « Saint-Georges » ou « Alma » peut tomber hors province. */
function withProvince(query: string, region: string): string {
  if (region !== "CA" || /\b(qu[ée]bec|qc)\b/i.test(query)) return query;
  return `${query}, Québec`;
}

export interface SearchPage {
  limit?: number;
  skip?: number;
  /** Juste avant chaque envoi payé (repli Google Places, pages Places suivantes) : false = ne rien envoyer */
  beforeSend?: () => Promise<boolean>;
  /** Outscraper répond « en attente » : l'adresse du résultat (déjà payé), à garder pour le relire après une coupure */
  onPending?: (location: string) => Promise<void> | void;
  /** Reprise : relire gratuitement ce résultat « en attente » au lieu de renvoyer la recherche */
  pendingLocation?: string;
}

async function searchPlaces(query: string, city: string, region = "CA", page: SearchPage = {}): Promise<SearchResult[]> {
  const outscrapeKey = process.env.OUTSCRAPER_API_KEY;
  const placesKey = process.env.GOOGLE_PLACES_API_KEY;
  const lang = region === "CA" ? "fr" : "en";

  // Outscraper. 0 résultat = 0 résultat ; une erreur est relancée telle quelle (clé ou crédits refusés → toute la
  // découverte s'arrête). Plus de repli vers la recherche Google Places COMPLÈTE en cas d'erreur : elle est payante
  // (≈ 35 $ / 1 000 recherches) et la clé Google sert maintenant à la recherche par identifiants, gratuite (searchPlaceIds).
  if (outscrapeKey) return searchViaOutscraper(query, city, outscrapeKey, region, lang, page);
  // Sans clé Outscraper seulement (configuration explicite) : recherche Google Places complète
  if (placesKey) {
    return searchViaGooglePlaces(query, city, placesKey, lang, region, page.beforeSend);
  }
  throw new DiscoveryQuotaError("Aucune clé de recherche configurée (OUTSCRAPER_API_KEY ou GOOGLE_PLACES_API_KEY).");
}

// ─── Outscraper implementation ──────────────

interface OutscraperResult {
  name?: string;
  address?: string;
  full_address?: string;
  phone?: string;
  website?: string;
  site?: string;
  location_link?: string;
  google_maps_url?: string;
  city?: string;
  reviews?: number;
  rating?: number;
  type?: string;
  category?: string;
  subtypes?: string;
  state?: string;
  postal_code?: string;
  place_id?: string;
  google_id?: string;
  country_code?: string;
}

const OUTSCRAPER_TIMEOUT_MS = 90_000;
const OUTSCRAPER_POLL_MAX_MS = 4 * 60_000;
/** Intervalle de relecture (5 s ; OUTSCRAPER_POLL_MS pour les tests) */
const pollInterval = () => Number(process.env.OUTSCRAPER_POLL_MS) || 5_000;

/** Erreur annoncée dans une réponse 2xx ({ error: true, errorMessage }) ou recherche terminée en échec. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function outscraperPayload(data: any): any {
  if (data?.error === true) throw new Error(`Outscraper : ${String(data.errorMessage || "erreur").slice(0, 200)}`);
  if (data?.status === "Failure") throw new Error("Outscraper : recherche terminée en échec (aucun résultat)");
  return data;
}

/** Relit une recherche « en attente » toutes les 5 s (4 min au plus). Le message contient « en attente » : jamais de nouvel essai payant. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function pollOutscraper(pending: { id?: string; results_location?: string }, apiKey: string): Promise<any> {
  const url = pending.results_location || `https://api.outscraper.cloud/requests/${encodeURIComponent(pending.id!)}`;
  if (!/^https:\/\/[a-z0-9.-]*outscraper\.(cloud|com|net)\//i.test(url)) throw new Error("Outscraper : adresse de résultat inattendue (en attente)");
  const deadline = Date.now() + OUTSCRAPER_POLL_MAX_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollInterval()));
    let res: Response;
    try {
      res = await fetch(url, { headers: { "X-API-KEY": apiKey }, signal: AbortSignal.timeout(30_000) });
    } catch {
      continue; // relecture gratuite : on réessaie au prochain tour
    }
    if (res.status === 204) throw new Error("Outscraper : recherche terminée en échec (aucun résultat)");
    if (!res.ok) continue;
    const body = await res.json().catch(() => null);
    if (!body || body.status === "Pending") continue;
    return body;
  }
  throw new Error("Outscraper : recherche toujours en attente après 4 min (non relancée pour ne pas la payer deux fois)");
}

async function searchViaOutscraper(query: string, city: string, apiKey: string, region = "CA", lang = "fr", page: SearchPage = {}): Promise<SearchResult[]> {
  // Avoid duplicating city if query already contains it
  const cityLower = city.toLowerCase();
  const queryHasCity = query.toLowerCase().includes(cityLower);
  const searchQuery = queryHasCity ? withProvince(query, region) : withProvince(`${query}, ${city}`, region);
  const params = new URLSearchParams({
    query: searchQuery,
    limit: String(page.limit ?? OUTSCRAPER_RESULTS_PER_QUERY),
    async: "false",
    language: lang,
    region,
  });
  // Page suivante (résultats 21 à 40…) : Outscraper saute les N premiers (multiple de 20)
  if (page.skip) params.set("skipPlaces", String(page.skip));

  const data = await outscraperGet(params, apiKey, page);
  // Outscraper returns { data: [[...results]] } for search-v3
  const results: OutscraperResult[] | null = Array.isArray(data?.data?.[0]) ? data.data[0] : (Array.isArray(data?.data) ? data.data : null);
  // Réponse 200 sans liste : une erreur, pas « 0 résultat » (sinon la recherche serait crue faite)
  if (!results) throw new Error(`Réponse Outscraper sans données (clés : ${Object.keys(data || {}).join(", ") || "aucune"})`);

  return results
    .filter((r) => r.name)
    .map((r, i) => mapOutscraperResult(r, query, city, (page.skip ?? 0) + i + 1));
}

/**
 * Fiches complètes de plusieurs identifiants Google (une recherche Outscraper par identifiant, facturée 1 fiche chacune).
 * Sert aux entreprises trouvées par Google Places mais absentes de la recherche par mot-clé d'Outscraper, surtout les
 * entreprises « zone desservie » (sans adresse publique), qu'Outscraper ne renvoie jamais par mot-clé.
 * `ranks` : position de chaque identifiant dans la recherche Google.
 */
export async function fetchPlacesByIds(ids: string[], query: string, city: string, apiKey: string, region = "CA", lang = "fr", page: SearchPage = {}, ranks: Map<string, number> = new Map()): Promise<SearchResult[]> {
  const params = new URLSearchParams();
  for (const id of ids) params.append("query", id);
  params.set("limit", "1");
  params.set("async", "false");
  params.set("language", lang);
  params.set("region", region);
  const data = await outscraperGet(params, apiKey, page);
  if (!Array.isArray(data?.data)) throw new Error(`Réponse Outscraper sans données (clés : ${Object.keys(data || {}).join(", ") || "aucune"})`);
  // Une liste par identifiant demandé (vide si Google ne connaît plus la fiche)
  const results: OutscraperResult[] = (data.data as unknown[]).flatMap((g) => (Array.isArray(g) ? g : g ? [g] : [])) as OutscraperResult[];
  return results
    .filter((r) => r.name)
    .map((r, i) => {
      const id = r.place_id || r.google_id;
      return mapOutscraperResult(r, query, city, (id && ranks.get(id)) || i + 1);
    });
}

/** Province d'un code postal canadien (1re lettre). */
const POSTAL_PROVINCE: Record<string, string> = {
  A: "NL", B: "NS", C: "PE", E: "NB", G: "QC", H: "QC", J: "QC", K: "ON", L: "ON", M: "ON", N: "ON", P: "ON", R: "MB", S: "SK", T: "AB", V: "BC", X: "NT", Y: "YT",
};
const POSTAL_RE = /\b([ABCEGHJ-NPRSTVXY])\d[A-Z][ -]?\d[A-Z]\d\b/;

/**
 * Province d'un résultat (QC, ON…), « US »… pour un autre pays, null si inconnue (entreprise sans adresse).
 * Code postal d'abord, sinon « , ON » dans l'adresse.
 */
export function provinceOf(r: Pick<SearchResult, "province" | "country" | "address">): string | null {
  if (r.country && r.country.toUpperCase() !== "CA") return r.country.toUpperCase();
  if (r.province) return r.province;
  const address = (r.address || "").toUpperCase();
  const postal = address.match(POSTAL_RE);
  if (postal) return POSTAL_PROVINCE[postal[1]] ?? null;
  const code = address.match(/,\s*(AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\b/);
  return code ? code[1] : null;
}

function mapOutscraperResult(r: OutscraperResult, query: string, city: string, rank: number): SearchResult {
  let website = r.website || r.site || undefined;
  if (website && !/^https?:\/\//i.test(website)) {
    website = "https://" + website;
  }
  const postal = (r.postal_code || "").toUpperCase().trim();
  return {
    companyName: r.name!,
    website,
    address: r.full_address || r.address || undefined,
    phone: r.phone || undefined,
    googleMapsUrl: r.location_link || r.google_maps_url || undefined,
    city: r.city || normalizeCityName(city),
    industry: r.type || r.category || query.replace(city, "").trim(),
    source: "outscraper",
    reviewCount: r.reviews,
    googleCategory: [r.type, r.category, r.subtypes].filter(Boolean).join(", ") || undefined,
    mainCategory: r.type || r.category || undefined,
    placeId: r.place_id || r.google_id || undefined,
    province: (/^[A-Z]\d[A-Z]/.test(postal) && POSTAL_PROVINCE[postal[0]]) || undefined,
    country: r.country_code || undefined,
    _rank: rank,
  };
}

/** Appel Outscraper (recherche ou fiches par identifiant) : erreurs de clé/crédits, réponse « en attente » relue sans repayer. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function outscraperGet(params: URLSearchParams, apiKey: string, page: SearchPage): Promise<any> {
  let data;
  if (page.pendingLocation) {
    // Reprise : recherche déjà envoyée (et payée) avant la coupure, restée « en attente » → relue gratuitement
    data = await pollOutscraper({ results_location: page.pendingLocation }, apiKey);
  } else {
    // Un délai dépassé n'annule PAS la recherche chez Outscraper (elle est facturée) : délai large, jamais de nouvel essai
    const res = await fetch(`https://api.outscraper.cloud/google-maps-search?${params}`, {
      method: "GET",
      headers: { "X-API-KEY": apiKey },
      signal: AbortSignal.timeout(OUTSCRAPER_TIMEOUT_MS),
    });

    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      if (res.status === 401 || res.status === 403) throw new DiscoveryQuotaError(`Clé Outscraper refusée (${res.status}). Vérifie OUTSCRAPER_API_KEY sur Railway.`);
      if (res.status === 402) throw new DiscoveryQuotaError("Crédits Outscraper épuisés (402). Ajoute des crédits sur outscraper.com puis relance la découverte.");
      throw new Error(`Outscraper API error: ${res.status} - ${text}`);
    }

    data = res.status === 204 ? { status: "Failure" } : await res.json();
    // Recherche longue : Outscraper répond « Pending » (202) avec l'adresse du résultat ; on la relit (gratuit) au lieu de
    // repayer — l'adresse est d'abord sauvegardée, pour la relire aussi après un redémarrage
    if (data?.status === "Pending" && (data.results_location || data.id)) {
      await page.onPending?.(data.results_location || `https://api.outscraper.cloud/requests/${encodeURIComponent(data.id)}`);
      data = await pollOutscraper(data, apiKey);
    }
  }
  return outscraperPayload(data);
}

// ─── Google Places : identifiants seulement (gratuit) ─────────────────

/**
 * Masque de champs de la recherche Google Places par identifiants. Avec SEULEMENT ces champs, Google facture le SKU
 * « Text Search Essentials (IDs Only) » : gratuit et illimité. NE RIEN AJOUTER : tout autre champ (nom, adresse,
 * pureServiceAreaBusiness…) fait passer la recherche au SKU Pro ou Enterprise (payants, 32–35 $ / 1 000 recherches).
 */
export const PLACES_IDS_FIELD_MASK = "places.id,nextPageToken";
const PLACES_IDS_PAGES = 3; // 3 × 20 = 60 identifiants au plus (limite de Google)
/** Clé Google refusée (API non activée, clé restreinte) : plus d'appels jusqu'au prochain redémarrage (nouvelle clé = redéploiement) */
let placesBroken: string | null = null;

/**
 * Identifiants Google des entreprises d'une recherche, entreprises « zone desservie » comprises (sans adresse publique :
 * invisibles pour la recherche par mot-clé d'Outscraper). Centrée sur la localité (coordonnées de geo-qc).
 */
export async function searchPlaceIds(query: string, locality: string, apiKey: string, region = "CA"): Promise<string[]> {
  if (placesBroken) throw new Error(placesBroken);
  const where = locate(locality) ?? getCityCoords(locality);
  const body: Record<string, unknown> = {
    textQuery: query,
    languageCode: region === "CA" ? "fr" : "en",
    regionCode: region,
    pageSize: 20,
    includePureServiceAreaBusinesses: true,
    ...(where && { locationBias: { circle: { center: { latitude: where.lat, longitude: where.lng }, radius: SEARCH_RADIUS_METERS } } }),
  };
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let p = 0; p < PLACES_IDS_PAGES; p++) {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": PLACES_IDS_FIELD_MASK },
      body: JSON.stringify(pageToken ? { ...body, pageToken } : body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let reason = text.slice(0, 200);
      try { reason = String(JSON.parse(text)?.error?.message ?? reason).slice(0, 200); } catch { /* texte brut */ }
      const message = `Google Places ${res.status} : ${reason}`;
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api.?key/i.test(text))) placesBroken = `clé Google refusée (${res.status} : ${reason}) — vérifie GOOGLE_PLACES_API_KEY dans Railway`;
      if (p > 0) break; // pages déjà reçues gardées
      throw new Error(placesBroken ?? message);
    }
    const data = await res.json();
    for (const place of (data.places ?? []) as { id?: string }[]) if (place.id && !ids.includes(place.id)) ids.push(place.id);
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return ids;
}

/** Tests : oublie une clé refusée. */
export function resetPlacesState() {
  placesBroken = null;
}

// ─── Google Places fallback ─────────────────

async function searchViaGooglePlaces(query: string, city: string, apiKey: string, lang = "fr", region = "CA", beforeSend?: () => Promise<boolean>): Promise<SearchResult[]> {
  const requestBody: Record<string, unknown> = {
    textQuery: withProvince(query, region),
    languageCode: lang,
    maxResultCount: 20,
  };

  const coords = getCityCoords(city);
  if (coords) {
    requestBody.locationBias = {
      circle: {
        center: { latitude: coords.lat, longitude: coords.lng },
        radius: SEARCH_RADIUS_METERS,
      },
    };
  }

  // Places API (New) renvoie 20 résultats par page, 3 pages max (60 résultats) via nextPageToken.
  const places: PlacesResult[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PLACES_PAGES; page++) {
    // Page suivante = envoi payé de plus : refusé après « Arrêter » (les pages déjà reçues sont gardées)
    if (page > 0 && beforeSend && !(await beforeSend())) break;
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.googleMapsUri,places.userRatingCount,nextPageToken",
      },
      body: JSON.stringify(pageToken ? { ...requestBody, pageToken } : requestBody),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const text = await res.text();
      // Une page suivante qui échoue ne doit pas faire perdre les résultats déjà obtenus
      if (page > 0) {
        console.warn(`[discovery] Google Places page ${page + 1} failed for "${query}": ${res.status}`);
        break;
      }
      throw new Error(`Google Places API error: ${res.status} - ${text}`);
    }

    const data = await res.json();
    places.push(...((data.places || []) as PlacesResult[]));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }

  return places
    .filter((p) => p.displayName?.text)
    .map((p) => {
      let website = p.websiteUri || undefined;
      if (website && !/^https?:\/\//i.test(website)) {
        website = "https://" + website;
      }

      return {
        companyName: p.displayName!.text,
        website,
        address: p.formattedAddress || undefined,
        phone: p.nationalPhoneNumber || undefined,
        googleMapsUrl: p.googleMapsUri || undefined,
        city: normalizeCityName(city),
        industry: query.replace(city, "").trim(),
        source: "google_places",
        reviewCount: p.userRatingCount,
      };
    });
}

// Clé « site web » pour repérer une même entreprise : domaine sans www, en minuscules.
// null pour les sites partagés (réseaux sociaux, annuaires) qui ne désignent pas une entreprise.
const SHARED_HOSTS = /(^|\.)(facebook|fb|instagram|linkedin|twitter|x|tiktok|youtube|google|goo|linktr|yelp|pagesjaunes|yellowpages|411habitation|411|canpages|houzz|homestars|kijiji|wixsite|wordpress|blogspot|square|godaddysites|business\.site|sites\.google)\.[a-z.]+$/i;
export function websiteKey(url?: string | null): string | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  if (!host.includes(".") || SHARED_HOSTS.test(host)) return null;
  return host;
}


// ═══════════════════════════════════════════════════════════════════════════════════════════════
// Découverte d'UNE ville, en deux temps :
//   1) searchCity   : recherches Google Maps (payées) → résultats bruts, gardés par la file de travail
//                     (une reprise après redémarrage ne repaie rien) ;
//   2) processCity  : dédoublonnage, filtres (chaque rejet gardé avec son motif), enregistrement.
// La file de travail persistante (src/lib/discovery-queue.ts) enchaîne les villes et survit aux déploiements.
// ═══════════════════════════════════════════════════════════════════════════════════════════════

/** Réglages de la recherche. Le mode économique est le défaut ; LEGACY_PLAN reproduit l'ancien comportement (banc d'essai « avant »). */
export interface SearchPlan {
  /** Catégories Google ajoutées aux mots-clés (calculées au lancement, cf. discovery-terms.ts) */
  autoTerms: boolean;
  /** Municipalités voisines des villes de moins de NEIGHBOUR_MAX_POP habitants */
  neighbours: boolean;
  /** Pages suivantes (21–60) seulement quand la page 1 est pleine et surtout faite d'entreprises nouvelles et pertinentes */
  adaptiveDepth: boolean;
  /** Catégorie Google générique (« Entrepreneur général ») gardée si le nom ou le site prouve le métier */
  genericFallback: boolean;
  /** legacy : < 3 entreprises jamais vues par recherche (avant filtres) ; relevant : entreprises nouvelles ET pertinentes */
  earlyStop: "legacy" | "relevant";
}
export const ECONOMIC_PLAN: SearchPlan = { autoTerms: true, neighbours: true, adaptiveDepth: true, genericFallback: true, earlyStop: "relevant" };
export const LEGACY_PLAN: SearchPlan = { autoTerms: false, neighbours: false, adaptiveDepth: false, genericFallback: false, earlyStop: "legacy" };

/** Mode économique : voisines seulement autour des villes moyennes (les grandes sont entourées de villes déjà ciblées). */
export const NEIGHBOUR_MAX_POP = 150_000;
const NEIGHBOURS_MAX = 6;
const NEIGHBOUR_RADIUS_KM = 25;
/** Recherches par municipalité voisine : les 2 termes les plus forts ; le 2e seulement si le 1er a rapporté */
const NEIGHBOUR_TERMS = 2;
const PAGE_SIZE = 20;
const MAX_DEPTH = 60;
const DEEPEN_MIN_RATIO = 0.6;
const CONCURRENCY = 4;
/** Fiches complètes achetées au plus par recherche, pour les identifiants Google encore inconnus */
const MAX_PLACES_DETAILS = 40;
/** L'API ignore « skipPlaces » (même page renvoyée) : plus de pages suivantes pour ce serveur */
let skipUnsupported = false;

export interface PlannedQuery {
  query: string;
  kind: "main" | "neighbour";
  locality: string;
  term: string;
  /** Recherche faite il y a moins de 30 jours (mémoire) : seulement la recherche Google par identifiants, gratuite,
   *  pour rattraper les entreprises « zone desservie » sans repayer la recherche Outscraper */
  placesOnly?: boolean;
}

/** Recherches d'une ville : modèles du Ciblage, puis chaque terme × ville, puis les voisines (2 meilleurs termes). */
export function buildCityQueries(city: string, settings: TargetingSettings, terms: string[], plan: SearchPlan, targetCities: string[], isOutscraper = true): PlannedQuery[] {
  const seen = new Set<string>();
  const main: PlannedQuery[] = [];
  const add = (list: PlannedQuery[], q: PlannedQuery) => {
    const k = queryKey(q.query);
    if (seen.has(k)) return;
    seen.add(k);
    list.push(q);
  };
  for (const sq of settings.searchQueries) add(main, { query: sq.replace(/\{city\}/gi, city), kind: "main", locality: city, term: sq });
  for (const t of terms) {
    add(main, { query: `${t} ${city}`, kind: "main", locality: city, term: t });
    // Variantes seulement pour Google Places (Outscraper facture chaque résultat)
    if (!isOutscraper) {
      add(main, { query: `${t} près de ${city}`, kind: "main", locality: city, term: t });
      add(main, { query: `${t} région de ${city}`, kind: "main", locality: city, term: t });
    }
  }
  // Pas de plafond ici : searchCity l'applique APRÈS la mémoire (les mots-clés suivants ont leur tour)
  const out = main;
  if (!plan.neighbours || terms.length === 0 || municipalityPopulation(city) >= NEIGHBOUR_MAX_POP) return out;
  const neighbours = neighbourMunicipalities(city, { radiusKm: NEIGHBOUR_RADIUS_KM, max: NEIGHBOURS_MAX, minPop: 1000, exclude: targetCities });
  for (const t of terms.slice(0, NEIGHBOUR_TERMS)) {
    for (const n of neighbours) add(out, { query: `${t} ${n.name}`, kind: "neighbour", locality: n.name, term: t });
  }
  return out;
}

export interface CityContext {
  workspaceId: string;
  city: string;
  settings: TargetingSettings;
  /** Termes de recherche (catégories ajoutées + mots-clés), cf. expandSearchTerms */
  terms: string[];
  /** Toutes les villes ciblées de la découverte (rattachement des localités, voisines exclues) */
  targetCities: string[];
  plan: SearchPlan;
  industry?: string;
  isCancelled: () => boolean;
  /** Relu en base juste avant chaque recherche payée : false = ne rien envoyer (« Arrêter » sur n'importe quel serveur,
   *  ville reprise par un autre serveur, crédits refusés ou cible atteinte entre-temps) */
  canSend?: () => Promise<boolean>;
  /** Juste avant d'enregistrer les prospects : la ville est toujours à ce serveur (sinon CancelledError) */
  assertOwner?: () => Promise<void>;
  /** Reprise : résultats déjà payés restés « en attente » à la coupure (clé de page → adresse du résultat) */
  pendingLocations?: Map<string, string>;
  onPhase?: (phase: string) => Promise<void> | void;
  /** Mémoire des recherches ; absente = tout chercher (banc d'essai) */
  memory?: QueryMemory;
  /** Banc d'essai : mesurer comme si la liste était vide (les prospects déjà connus comptent comme trouvés) */
  ignoreExisting?: boolean;
  /** Pages Google Maps déjà reçues (reprise après redémarrage, banc d'essai) : réutilisées sans repayer */
  pageCache?: Map<string, SearchResult[]>;
  /** Nouveaux prospects encore voulus : on arrête de chercher dans la ville vers 2× ce nombre (cible de la découverte) */
  wantNew?: number;
  /** Sauvegarde des recherches déjà payées après chaque vague (un redémarrage ne les repaie pas) */
  onCheckpoint?: (partial: CitySearch) => Promise<void>;
  /** Reprise : recherches déjà finies avant la coupure (pas une page payée de plus pour elles) */
  finishedQueries?: Set<string>;
}

export interface QueryStat {
  query: string;
  /** main | neighbour ; « places » = recherche Google seulement (mémoire), jamais mémorisée */
  kind: string;
  locality: string;
  received: number;
  relevantNew: number;
  pages: number;
  error?: string;
  /** Recherche Google par identifiants en échec (la recherche Outscraper, elle, a réussi) */
  placesError?: string;
  /** Fiches achetées chez Outscraper pour des identifiants Google inconnus */
  placesBought?: number;
  /** Interrompue par un arrêt (« Arrêter », clé refusée) : pages suivantes peut-être manquantes, jamais mémorisée */
  truncated?: boolean;
}

export interface CitySearch {
  results: SearchResult[];
  queries: QueryStat[];
  /** Recherches faites il y a moins de 30 jours : sautées, leurs prospects sont réutilisés */
  skipped: { query: string; prospectIds: string[] }[];
  /** Résultats facturés par Outscraper */
  records: number;
  /** Recherches non lancées : la ville ne donnait plus rien de nouveau */
  avoided: number;
  /** Clé ou crédits refusés : toute la découverte doit s'arrêter */
  quotaError?: string;
  /** Page reçue → positions [début, fin) dans results (reprise, mesure « avant » du banc d'essai) */
  pages?: Record<string, [number, number]>;
  /** false = sauvegarde en cours de route (la ville n'a pas fini ses recherches) */
  complete?: boolean;
  /** Recherches payées encore « en attente » (clé de page → adresse du résultat) : relues après une coupure */
  pending?: Record<string, string>;
}

const pageKey = (query: string, skip = 0) => `${queryKey(query)}#${skip}`;
/** Page des entreprises ajoutées par la recherche Google par identifiants (fiches achetées ou rejets réutilisés) */
const placesPageKey = (query: string) => `${queryKey(query)}#places`;

/**
 * Fiches déjà payées d'entreprises rejetées par une découverte précédente (discovery_rejections.data) :
 * réutilisées sans repayer, et jugées à nouveau par les filtres (un rejet d'un autre métier peut être pertinent ici).
 */
async function rejectedResultsByPlace(workspaceId: string, ids: string[]): Promise<Map<string, SearchResult>> {
  const out = new Map<string, SearchResult>();
  if (ids.length === 0) return out;
  const rows = await prisma.discoveryRejection.findMany({
    where: { workspaceId, OR: ids.map((id) => ({ data: { path: ["placeId"], equals: id } })) },
    orderBy: { createdAt: "desc" },
    select: { data: true },
  });
  for (const row of rows) {
    const d = row.data as unknown as SearchResult | null;
    if (d?.placeId && d.companyName && !out.has(d.placeId)) out.set(d.placeId, d);
  }
  return out;
}

/** Pages déjà reçues d'une recherche de ville, réutilisables par une autre mesure de la même ville. */
export function buildPageCache(search: CitySearch): Map<string, SearchResult[]> {
  const cache = new Map<string, SearchResult[]>();
  for (const [key, [start, end]] of Object.entries(search.pages ?? {})) cache.set(key, search.results.slice(start, end));
  return cache;
}

type Existing = { id: string; archived: boolean; batchId: string | null; placeId?: string | null };
type ExistingIndex = {
  byPlace: Map<string, Existing>;
  byName: Map<string, Existing>;
  byPhone: Map<string, Existing>;
  bySite: Map<string, Existing>;
};

const nameCityKey = (name: string, city: string) => `${name.toLowerCase().trim()}|${(city || "").toLowerCase().trim()}`;
const phoneKey = (phone?: string | null) => {
  const d = (phone || "").replace(/\D/g, "");
  return d.length >= 7 ? d : null;
};

async function loadExisting(workspaceId: string, ignore = false): Promise<ExistingIndex> {
  if (ignore) return { byPlace: new Map(), byName: new Map(), byPhone: new Map(), bySite: new Map() };
  const rows = await prisma.prospect.findMany({
    where: { workspaceId },
    select: { id: true, companyName: true, city: true, phone: true, website: true, googlePlaceId: true, archivedAt: true, importBatchId: true },
  });
  const idx: ExistingIndex = { byPlace: new Map(), byName: new Map(), byPhone: new Map(), bySite: new Map() };
  // Les prospects actifs passent devant les archivés (même entreprise inscrite deux fois)
  for (const p of [...rows].sort((a, b) => (a.archivedAt ? 1 : 0) - (b.archivedAt ? 1 : 0)).reverse()) {
    const v: Existing = { id: p.id, archived: !!p.archivedAt, batchId: p.importBatchId ?? null, placeId: p.googlePlaceId ?? null };
    if (p.googlePlaceId) idx.byPlace.set(p.googlePlaceId, v);
    idx.byName.set(nameCityKey(p.companyName, p.city || ""), v);
    const ph = phoneKey(p.phone);
    if (ph) idx.byPhone.set(ph, v);
    const site = websiteKey(p.website);
    if (site) idx.bySite.set(site, v);
  }
  return idx;
}

function findExisting(idx: ExistingIndex, r: SearchResult): Existing | null {
  if (r.placeId && idx.byPlace.has(r.placeId)) return idx.byPlace.get(r.placeId)!;
  const byName = idx.byName.get(nameCityKey(r.companyName, r.city));
  if (byName) return byName;
  const ph = phoneKey(r.phone);
  if (ph && idx.byPhone.has(ph)) return idx.byPhone.get(ph)!;
  const site = websiteKey(r.website);
  if (site && idx.bySite.has(site)) return idx.bySite.get(site)!;
  return null;
}

/**
 * Repêchage : la MÊME entreprise est-elle déjà dans la liste ? Identité stricte (identifiant Google, sinon nom + ville) ;
 * un téléphone ou un site partagé ne suffit pas (deux entreprises d'un même propriétaire restent distinctes).
 * Un prospect actif passe avant un archivé.
 */
/** « equals » insensible à la casse = ILIKE en Postgres : % _ et \ échappés pour comparer le texte tel quel. */
export const likeLiteral = (t: string) => t.replace(/[\\%_]/g, (c) => "\\" + c);

export async function findExistingProspect(workspaceId: string, r: SearchResult): Promise<Existing | null> {
  const literal = likeLiteral;
  const city = (r.city || "").trim();
  const or: Prisma.ProspectWhereInput[] = [{
    companyName: { equals: literal(r.companyName.trim()), mode: "insensitive" },
    ...(city ? { city: { equals: literal(city), mode: "insensitive" } } : { OR: [{ city: null }, { city: "" }] }),
  }];
  if (r.placeId) or.unshift({ googlePlaceId: r.placeId });
  const rows = await prisma.prospect.findMany({
    where: { workspaceId, OR: or },
    select: { id: true, archivedAt: true, importBatchId: true, googlePlaceId: true },
    take: 20,
  });
  const samePlace = rows.filter((p) => !!r.placeId && p.googlePlaceId === r.placeId);
  // Un prospect actif (même fiche Google d'abord) : l'entreprise est déjà dans la liste ; sinon l'archivé (→ refus)
  const pick = samePlace.find((p) => !p.archivedAt) ?? rows.find((p) => !p.archivedAt) ?? samePlace[0] ?? rows[0];
  return pick ? { id: pick.id, archived: !!pick.archivedAt, batchId: pick.importBatchId ?? null } : null;
}

// ─── Pertinence (partagée par l'arrêt anticipé et les filtres) ───

// Synonymes de catégories Google, comparés SANS accents (avant : « rénovation », « gouttière »… ne correspondaient jamais)
const CATEGORY_SYNONYMS: string[][] = [
  ["cleaning", "clean", "wash", "janitorial", "maid", "housekeep", "custodial", "sanitation", "nettoyage", "menage"],
  ["washing", "wash", "clean", "pressure", "power", "lavage"],
  ["pressure", "power wash", "pressure wash", "exterior clean", "pression"],
  ["window", "glass", "vitre", "fenetre"],
  ["gutter", "eavestrough", "gouttiere", "downspout"],
  ["fence", "fencing", "cloture", "gate"],
  ["roof", "roofing", "couvreur", "shingle", "toit", "toiture", "bardeau", "membrane", "elastomere", "ferblant"],
  ["paving", "paver", "asphalt", "concrete", "driveway", "pave", "pavage"],
  ["siding", "revetement", "exterior", "cladding"],
  ["renovation", "remodel", "contractor", "construction"],
  ["demolition", "demo", "deconstruction", "excavat"],
  ["detailing", "detail", "auto detail", "car detail", "esthetique"],
  ["landscaping", "landscape", "lawn", "garden", "yard", "paysag"],
  ["painting", "painter", "paint", "peintur", "peintre"],
  ["plumbing", "plumber", "plomb"],
  ["electrical", "electrician", "electric"],
  ["hvac", "heating", "cooling", "air condition", "climatisation", "chauffage", "thermopompe"],
  // « Entrepreneur en calorifugeage » = catégorie Google des isolateurs (sans ce groupe : 269 isolateurs rejetés
  // « sans rapport avec le Ciblage » en une journée, dont tous ceux de Drummondville)
  ["isolation", "isolant", "insulation", "calorifug"],
  ["immobilier", "property", "real estate", "gestion", "locati", "rental", "apartment", "building management"],
];

/** Catégories (principales, exactes) qui ne disent pas le métier : un couvreur peut être inscrit « Entrepreneur général ». */
const GENERIC_CATEGORIES = new Set([
  "entrepreneur general", "entrepreneur en construction", "entreprise de construction", "entrepreneur en renovation",
  "entreprise de renovation", "service de renovation", "renovation", "construction", "entrepreneur", "entreprise",
  "general contractor", "contractor", "construction company", "remodeler", "handyman", "homme a tout faire",
]);

/** Mots qui prouvent le métier : termes + mots-clés + modèles de recherche, sans mots génériques ni noms de villes. */
export function tradeWords(ctx: Pick<CityContext, "terms" | "settings" | "targetCities">): string[] {
  const stop = new Set(["de", "du", "des", "le", "la", "les", "et", "en", "au", "aux", "un", "une", "pres", "region", "the", "and", "in", "of", "for", "near", "city", ...GENERIC_TRADE_WORDS]);
  for (const c of ctx.targetCities) for (const w of foldText(c).split(/[\s,'-]+/)) stop.add(w);
  const words = [...ctx.terms, ...ctx.settings.keywords, ...ctx.settings.searchQueries.map((q) => q.replace(/\{city\}/gi, ""))]
    .flatMap((t) => foldText(t).split(/[\s,'’/-]+/))
    .filter((w) => w.length > 2 && !stop.has(w));
  return [...new Set(words)];
}

function categoryMatches(r: SearchResult, words: string[]): boolean {
  if (!r.googleCategory) return true;
  const cat = foldText(r.googleCategory);
  if (words.some((w) => cat.includes(w))) return true;
  return CATEGORY_SYNONYMS.some((group) => words.some((w) => group.some((s) => w.includes(s) || s.includes(w))) && group.some((s) => cat.includes(s)));
}

function isGenericCategory(r: SearchResult): boolean {
  const main = foldText(r.mainCategory || (r.googleCategory || "").split(",")[0] || "").replace(/\s+/g, " ").trim();
  return GENERIC_CATEGORIES.has(main);
}

function nameProvesTrade(r: SearchResult, words: string[]): boolean {
  const name = foldText(r.companyName);
  const site = (websiteKey(r.website) || "").replace(/[^a-z0-9]/g, "");
  return words.some((w) => w.length > 3 && (name.includes(w) || site.includes(w)));
}

type Verdict = { keep: true; needsSiteProof?: boolean } | { keep: false; stage: string; reason: string };

/** Filtres rapides (sans visite du site) : industrie, catégorie Google, mots bloqués. */
function quickVerdict(r: SearchResult, ctx: CityContext, words: string[]): Verdict {
  // Hors Québec (ex. une entreprise de Toronto ramenée par « isolation Drummondville ») : jamais gardée.
  // Province inconnue (entreprise « zone desservie », sans adresse) : gardée, elle a été trouvée près de la ville.
  const province = ctx.settings.region === "CA" ? provinceOf(r) : null;
  if (province && province !== "QC") return { keep: false, stage: "hors_quebec", reason: `Hors Québec (${province}${r.address ? ` : ${r.address}` : ""})` };
  const keywords = [...ctx.settings.keywords, ...ctx.terms];
  const queries = r._queries?.length ? r._queries : [r._searchQuery || ""];
  // Non pertinent seulement si TOUTES les recherches qui l'ont ramené le disent (plus de dépendance à l'ordre d'arrivée)
  if (queries.every((q) => isIrrelevantResult(r.companyName, q, r.googleCategory, r.website, r.mainCategory, keywords))) {
    return { keep: false, stage: "industrie", reason: `Autre industrie (catégorie « ${r.mainCategory || r.googleCategory || "?"} »)` };
  }
  if (!categoryMatches(r, words)) {
    if (ctx.plan.genericFallback && isGenericCategory(r)) {
      if (nameProvesTrade(r, words)) return { keep: true };
      if (r.website) return { keep: true, needsSiteProof: true };
      return { keep: false, stage: "categorie_generique", reason: `Catégorie générique « ${r.mainCategory || r.googleCategory} », rien dans le nom ne prouve le métier` };
    }
    return { keep: false, stage: "categorie_google", reason: `Catégorie Google « ${r.googleCategory} » sans rapport avec le Ciblage` };
  }
  const blocked = ctx.settings.blockedKeywords.find((bk) => containsWholePhrase([r.companyName, r.mainCategory].filter(Boolean).join(" "), bk));
  if (blocked) return { keep: false, stage: "mot_bloque", reason: `Mot bloqué « ${blocked} »` };
  return { keep: true };
}

// ─── 1) Recherches Google Maps ───

export async function searchCity(ctx: CityContext): Promise<CitySearch> {
  const outscraperKey = process.env.OUTSCRAPER_API_KEY;
  const isOutscraper = !!outscraperKey;
  // Recherche Google par identifiants (gratuite) + fiches Outscraper des inconnus : les entreprises « zone desservie »
  const placesKey = process.env.GOOGLE_PLACES_API_KEY;
  // (pas pour le banc d'essai, qui mesure les plans de recherche Outscraper sans tenir compte de la liste)
  const placesOn = !!placesKey && isOutscraper && !ctx.ignoreExisting;
  const normalizedCity = normalizeCityName(ctx.city);
  const planned = buildCityQueries(ctx.city, ctx.settings, ctx.terms, ctx.plan, ctx.targetCities, isOutscraper);
  const skipped: CitySearch["skipped"] = [];
  const toRun: PlannedQuery[] = [];
  const cap = ctx.settings.maxQueriesPerCity ?? DEFAULT_QUERIES_PER_CITY;
  let mainCount = 0;
  let capped = 0;
  for (const q of planned) {
    const recent = ctx.memory?.recent.get(queryKey(q.query));
    if (recent) {
      skipped.push({ query: q.query, prospectIds: recent });
      // Déjà cherchée chez Outscraper : seulement Google (gratuit), qui rattrape les entreprises sans adresse
      if (placesOn) toRun.push({ ...q, placesOnly: true });
      continue;
    }
    if (q.kind === "main") {
      if (mainCount >= cap) { capped++; continue; }
      mainCount++;
    }
    toRun.push(q);
  }
  const out: CitySearch = { results: [], queries: [], skipped, records: 0, avoided: capped, pages: {}, pending: {}, complete: false };
  if (toRun.length === 0) { out.complete = true; return out; }

  const existing = await loadExisting(ctx.workspaceId, ctx.ignoreExisting);
  const words = tradeWords(ctx);
  const run = { names: new Set<string>(), phones: new Set<string>(), sites: new Set<string>(), places: new Set<string>() };
  // Fiches Google déjà prises en charge par une passe « zones desservies » (achetées ou réutilisées)
  const claimed = new Set<string>();
  // Entreprise jamais vue (ni dans la liste, ni plus tôt dans cette ville) ? Marque aussi qu'elle est vue.
  const isFresh = (r: SearchResult): boolean => {
    const name = r.companyName.toLowerCase().trim();
    const ph = phoneKey(r.phone);
    const site = websiteKey(r.website);
    const known =
      (!!r.placeId && run.places.has(r.placeId)) || run.names.has(name) || (!!ph && run.phones.has(ph)) || (!!site && run.sites.has(site)) ||
      !!findExisting(existing, r);
    if (r.placeId) run.places.add(r.placeId);
    run.names.add(name);
    if (ph) run.phones.add(ph);
    if (site) run.sites.add(site);
    return !known;
  };
  let stopAll = false;
  let done = 0;
  const total = toRun.length;
  // Juste avant chaque envoi payé : pas après « Arrêter », un refus de crédits, ni par un serveur qui n'a plus la ville
  const canPay = async () => !stopAll && !ctx.isCancelled() && (!ctx.canSend || (await ctx.canSend())) && !stopAll;
  // Requêtes en base des recherches lancées en parallèle : une à la fois (règle du projet, pool Prisma)
  let dbChain: Promise<unknown> = Promise.resolve();
  const serialDb = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = dbChain.then(fn);
    dbChain = p.catch(() => undefined);
    return p;
  };
  // Cible de la découverte : assez d'entreprises nouvelles et pertinentes → plus de nouvelles recherches dans la ville
  let relevantTotal = 0;
  const enough = () => ctx.wantNew != null && relevantTotal >= Math.max(1, ctx.wantNew) * 2;
  // Sauvegarde des pages payées : l'instantané est pris tout de suite (les recherches voisines continuent d'écrire) ;
  // une sauvegarde demandée pendant une autre est regroupée en UNE écriture de plus, jamais sautée
  const snapshot = (): CitySearch => ({
    ...out, results: out.results.slice(), pages: { ...out.pages }, queries: out.queries.slice(), pending: { ...out.pending }, complete: false,
  });
  let saving: Promise<void> | null = null;
  let dirty = false;
  const checkpoint = (): Promise<void> => {
    if (!ctx.onCheckpoint) return Promise.resolve();
    if (saving) { dirty = true; return saving; }
    saving = (async () => {
      try {
        do { dirty = false; await ctx.onCheckpoint!(snapshot()); } while (dirty);
      } finally {
        saving = null;
      }
    })();
    return saving;
  };

  const fetchPage = async (q: PlannedQuery, page: SearchPage = {}): Promise<{ rs: SearchResult[]; cached: boolean } | null> => {
    const key = pageKey(q.query, page.skip ?? 0);
    const hit = ctx.pageCache?.get(key);
    if (hit) return { rs: hit.map((r) => ({ ...r })), cached: true };
    // Reprise : recherche payée restée « en attente » à la coupure → relue gratuitement (comptée une fois, jamais renvoyée)
    const waiting = ctx.pendingLocations?.get(key);
    if (waiting) {
      ctx.pendingLocations!.delete(key);
      out.pending![key] = waiting;
      try {
        return { rs: await searchPlaces(q.query, q.locality, ctx.settings.region, { ...page, pendingLocation: waiting }), cached: false };
      } finally {
        delete out.pending![key];
      }
    }
    const beforeSend = canPay;
    const onPending = async (location: string) => { out.pending![key] = location; await checkpoint(); };
    for (let attempt = 1; attempt <= 2; attempt++) {
      // Aucune recherche payée après « Arrêter » ou un refus de crédits (nouvel essai compris), même cliqué sur un autre
      // serveur, ni par un serveur qui n'a plus la ville
      if (!(await beforeSend())) { stopAll = true; return null; }
      try {
        // Recherche déjà envoyée = déjà payée : sa réponse est attendue et gardée même si « Arrêter » arrive entre-temps
        // (seuls les envois suivants sont refusés)
        return { rs: await searchPlaces(q.query, q.locality, ctx.settings.region, { ...page, beforeSend, onPending }), cached: false };
      } catch (error) {
        if (error instanceof CancelledError) { stopAll = true; return null; } // repli Google Places refusé
        if (error instanceof DiscoveryQuotaError) { out.quotaError = error.message; stopAll = true; return null; }
        const message = error instanceof Error ? error.message : String(error);
        // Nouvel essai seulement quand la recherche n'a sûrement pas été faite (limite 429, passerelle, réseau).
        // Jamais après un délai dépassé ou une réponse « en attente » : Outscraper l'aurait faite (et facturée) deux fois.
        if (attempt === 1 && !/timeout|aborted|en attente/i.test(message) && /\b(429|502|503|504)\b|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(message)) {
          await new Promise((r) => setTimeout(r, /429/.test(message) ? 5000 : 3000));
          continue;
        }
        if (/429/.test(message)) { out.quotaError = "Outscraper refuse les recherches (429 : limite atteinte). Réessaie plus tard."; stopAll = true; }
        throw error;
      } finally {
        delete out.pending![key];
      }
    }
    return null;
  };

  const tag = (rs: SearchResult[], q: PlannedQuery): SearchResult[] =>
    rs.map((r) => {
      const city = r.city ? normalizeCityName(r.city) : q.kind === "main" ? normalizedCity : q.locality;
      return {
        ...r,
        city,
        searchCity: targetCityFor(city, ctx.targetCities, ctx.city) ?? undefined,
        industry: ctx.industry || r.industry,
        _searchQuery: q.query,
        _queries: [q.query],
      };
    });

  /**
   * Recherche Google par identifiants (gratuite), puis fiches des identifiants inconnus : rejets d'une découverte
   * précédente réutilisés sans repayer, les autres achetés chez Outscraper (≈ 3 $ / 1 000). Page « #places » gardée
   * comme les autres (reprise sans repayer). Une erreur Google n'arrête rien : la recherche Outscraper est déjà faite.
   */
  const placesPass = async (q: PlannedQuery, stat: QueryStat, absorb: (page: SearchResult[], key: string, billed: number) => number): Promise<void> => {
    const key = placesPageKey(q.query);
    const lang = ctx.settings.region === "CA" ? "fr" : "en";
    const hit = ctx.pageCache?.get(key);
    if (hit) { absorb(tag(hit.map((r) => ({ ...r })), q), key, 0); return; }
    const waiting = ctx.pendingLocations?.get(key);
    if (waiting) {
      // Fiches déjà payées, restées « en attente » à la coupure : relues gratuitement
      ctx.pendingLocations!.delete(key);
      out.pending![key] = waiting;
      try {
        const rs = await fetchPlacesByIds([], q.query, q.locality, outscraperKey!, ctx.settings.region, lang, { pendingLocation: waiting });
        absorb(tag(rs, q), key, rs.length);
        await checkpoint();
      } finally {
        delete out.pending![key];
      }
      return;
    }
    // Reprise : recherche finie avant la coupure → aucune fiche payée de plus
    if (ctx.finishedQueries?.has(q.query)) return;
    let ids: string[];
    try {
      ids = await searchPlaceIds(q.query, q.locality, placesKey!, ctx.settings.region);
    } catch (error) {
      stat.placesError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      console.error(`[discovery] recherche Google « ${q.query} » en échec :`, stat.placesError);
      return;
    }
    const ranks = new Map(ids.map((id, i) => [id, i + 1] as [string, number]));
    // Inconnues seulement : ni déjà reçues dans cette ville (recherche Outscraper comprise), ni déjà dans la liste (archivées comprises)
    const unseen = ids.filter((id) => !run.places.has(id) && !existing.byPlace.has(id) && !claimed.has(id));
    for (const id of unseen) claimed.add(id); // une recherche voisine lancée en même temps ne la rachète pas
    if (unseen.length === 0) {
      out.pages![key] = [out.results.length, out.results.length]; // rien à acheter : gardé (pas refait à la reprise)
      return;
    }
    const reused = await serialDb(() => rejectedResultsByPlace(ctx.workspaceId, unseen));
    const toBuy = unseen.filter((id) => !reused.has(id)).slice(0, MAX_PLACES_DETAILS);
    let bought: SearchResult[] = [];
    let paid = 0;
    if (toBuy.length > 0) {
      if (!(await canPay())) { stopAll = true; stat.truncated = true; return; }
      const onPending = async (location: string) => { out.pending![key] = location; await checkpoint(); };
      try {
        bought = await fetchPlacesByIds(toBuy, q.query, q.locality, outscraperKey!, ctx.settings.region, lang, { onPending }, ranks);
        paid = toBuy.length;
        stat.placesBought = toBuy.length;
      } catch (error) {
        if (error instanceof DiscoveryQuotaError) { out.quotaError = error.message; stopAll = true; stat.truncated = true; return; }
        stat.placesError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        console.error(`[discovery] fiches Google de « ${q.query} » en échec :`, stat.placesError);
      } finally {
        delete out.pending![key];
      }
    }
    const page = [
      ...unseen.filter((id) => reused.has(id)).map((id) => ({ ...reused.get(id)!, _rank: ranks.get(id) })),
      ...bought,
    ].sort((a, b) => (a._rank ?? 99) - (b._rank ?? 99));
    absorb(tag(page, q), key, paid);
    if (paid > 0) await checkpoint();
  };

  /** Lance une recherche (+ pages suivantes si rentables) ; renvoie [reçus, nouveaux selon la règle d'arrêt]. */
  const exec = async (q: PlannedQuery): Promise<[number, number]> => {
    const stat: QueryStat = { query: q.query, kind: q.placesOnly ? "places" : q.kind, locality: q.locality, received: 0, relevantNew: 0, pages: 0 };
    let freshForStop = 0;
    let cut = false; // l'arrêt a coupé CETTE recherche (page refusée, ou page suivante voulue mais jamais demandée)
    // Outscraper facture une recherche vide comme 1 résultat
    const billedFor = (rs: SearchResult[], cached: boolean) => (cached ? 0 : isOutscraper ? Math.max(1, rs.length) : rs.length);
    const absorb = (page: SearchResult[], key: string, billed: number): number => {
      let rel = 0;
      for (const r of page) {
        const fresh = isFresh(r);
        const relevant = fresh && quickVerdict(r, ctx, words).keep;
        if (relevant) rel++;
        if (ctx.plan.earlyStop === "legacy" ? fresh : relevant) freshForStop++;
      }
      relevantTotal += rel;
      stat.received += page.length;
      stat.relevantNew += rel;
      stat.pages++;
      out.records += billed;
      out.pages![key] = [out.results.length, out.results.length + page.length];
      out.results.push(...page);
      return rel;
    };
    try {
      if (!q.placesOnly) {
      const first = await fetchPage(q);
      if (!first) { cut = true; return [0, 0]; } // fetchPage ne renvoie null qu'après un arrêt ou un refus
      const page1 = tag(first.rs, q);
      let lastRel = absorb(page1, pageKey(q.query, 0), billedFor(page1, first.cached));
      if (!first.cached) await checkpoint(); // page payée sauvegardée tout de suite (un redémarrage ne la repaie pas)
      let last = page1;
      // Profondeur adaptative : page suivante seulement si la précédente est pleine et surtout faite d'entreprises nouvelles et pertinentes
      // (la cible n'arrête PAS une recherche commencée : la mémoire la croirait finie et ses pages suivantes seraient perdues)
      while (ctx.plan.adaptiveDepth && isOutscraper && q.kind === "main" && !skipUnsupported &&
             last.length >= PAGE_SIZE && lastRel / last.length >= DEEPEN_MIN_RATIO && stat.received < MAX_DEPTH) {
        // Reprise : recherche déjà finie avant la coupure → seulement ses pages déjà payées, aucune nouvelle
        if (ctx.finishedQueries?.has(q.query) && !ctx.pageCache?.has(pageKey(q.query, stat.received)) && !ctx.pendingLocations?.has(pageKey(q.query, stat.received))) break;
        if (stopAll) { cut = true; break; } // elle voulait sa page suivante : pages manquantes
        const skip = stat.received;
        const next = await fetchPage(q, { limit: PAGE_SIZE, skip });
        if (!next) { cut = true; break; }
        // Bail prolongé entre les pages (une page « en attente » peut prendre plusieurs minutes)
        await ctx.onPhase?.(`Recherches Google Maps… (${done}/${total})`);
        if (next.rs.length === 0) {
          if (!next.cached) out.records += 1;
          out.pages![pageKey(q.query, skip)] = [out.results.length, out.results.length]; // page vide gardée : pas repayée à la reprise
          break;
        }
        if ((next.rs[0].placeId && next.rs[0].placeId === page1[0]?.placeId) || next.rs[0].companyName === page1[0]?.companyName) {
          skipUnsupported = true; // l'API a renvoyé la même page : on ne repaiera plus de pages suivantes
          console.warn("[discovery] skipPlaces ignoré par Outscraper : pages suivantes désactivées");
          if (!next.cached) out.records += next.rs.length;
          break;
        }
        last = tag(next.rs, q);
        lastRel = absorb(last, pageKey(q.query, skip), billedFor(last, next.cached));
        if (!next.cached) await checkpoint();
      }
      }
      // Entreprises que seule la recherche Google voit (« zone desservie », sans adresse) : identifiants gratuits,
      // fiches complètes achetées chez Outscraper pour les inconnues seulement
      if (placesOn && !stopAll) await placesPass(q, stat, absorb);
    } catch (error) {
      if (stopAll) cut = true;
      stat.error = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      console.error(`[discovery] recherche « ${q.query} » en échec :`, stat.error);
    } finally {
      if (cut) stat.truncated = true;
      done++;
      out.queries.push(stat);
      await ctx.onPhase?.(`Recherches Google Maps… (${done}/${total})`);
    }
    return [stat.received, freshForStop];
  };

  // Ville : la recherche la plus forte part seule, puis les suivantes par vagues ; on arrête quand une vague n'apporte plus rien
  const main = toRun.filter((q) => q.kind === "main");
  let next = 0;
  while (!stopAll && next < main.length) {
    if (ctx.isCancelled()) { stopAll = true; break; }
    if (enough()) { out.avoided += main.length - next; break; }
    const wave = main.slice(next, next + (next === 0 ? 1 : isOutscraper ? CONCURRENCY : 1));
    next += wave.length;
    const counts = await Promise.all(wave.map(exec));
    await checkpoint();
    const received = counts.reduce((s, [n]) => s + n, 0);
    const fresh = counts.reduce((s, [, f]) => s + f, 0);
    const exhausted = ctx.plan.earlyStop === "legacy"
      ? received > 0 && fresh < 3 * wave.length
      : received > 0 && (wave.length === 1 ? fresh === 0 : fresh < 2 * wave.length);
    if (exhausted && next < main.length) {
      out.avoided += main.length - next;
      break;
    }
  }

  // Municipalités voisines : le terme le plus fort partout, le 2e seulement là où le 1er a rapporté
  const neighbours = toRun.filter((q) => q.kind === "neighbour");
  const firstTerm = planned.find((q) => q.kind === "neighbour")?.term;
  const firstPass = neighbours.filter((q) => q.term === firstTerm);
  const productive = new Set<string>();
  // 1er terme déjà cherché (mémoire) : la municipalité est productive s'il avait rapporté au moins 2 entreprises
  for (const q of planned) {
    if (q.kind === "neighbour" && q.term === firstTerm && (ctx.memory?.recent.get(queryKey(q.query))?.length ?? 0) >= 2) productive.add(q.locality);
  }
  let ranNeighbours = 0;
  for (let i = 0; i < firstPass.length && !stopAll; i += CONCURRENCY) {
    if (ctx.isCancelled()) { stopAll = true; break; }
    if (enough()) break;
    const wave = firstPass.slice(i, i + CONCURRENCY);
    ranNeighbours += wave.length;
    const counts = await Promise.all(wave.map(exec));
    wave.forEach((q, j) => { if (counts[j][1] >= 2) productive.add(q.locality); });
    await checkpoint();
  }
  const secondPass = neighbours.filter((q) => q.term !== firstTerm && productive.has(q.locality));
  for (let i = 0; i < secondPass.length && !stopAll; i += CONCURRENCY) {
    if (ctx.isCancelled()) { stopAll = true; break; }
    if (enough()) break;
    const wave = secondPass.slice(i, i + CONCURRENCY);
    ranNeighbours += wave.length;
    await Promise.all(wave.map(exec));
    await checkpoint();
  }
  if (!stopAll) out.avoided += neighbours.length - ranNeighbours;
  // Arrêtée en route (« Arrêter », clé refusée) : la ville n'a pas fini ses recherches
  out.complete = !stopAll;
  return out;
}

// ─── 2) Filtres et enregistrement ───

export interface KeptSummary {
  name: string;
  phone?: string;
  city: string;
  /** Ville ciblée de rattachement (Saint-Nicéphore → Drummondville) */
  searchCity?: string;
  website?: string;
  placeId?: string;
  prospectId?: string;
  known: boolean;
}

export interface Rejection {
  companyName: string;
  city: string;
  stage: string;
  reason: string;
  data: SearchResult;
}

export interface CityOutcome {
  /** Entreprises uniques reçues */
  found: number;
  created: string[];
  /** Déjà dans la liste (non archivées) et pertinentes pour ce métier */
  known: string[];
  /** Apportées par des recherches récentes, sautées sans repayer */
  reused: string[];
  kept: KeptSummary[];
  rejections: Rejection[];
  drops: Record<string, number>;
  perQuery: { query: string; received: number; keptIds: string[] }[];
  cancelled: boolean;
  errors: string[];
}

/** Crée le prospect d'un résultat Google Maps. Renvoie son id, ou celui du prospect existant (même nom + ville). */
export async function createProspectFromResult(
  result: SearchResult,
  o: { workspaceId: string; batchId?: string; name?: string; confidence?: number; needsReview?: boolean }
): Promise<{ id: string; created: boolean } | null> {
  const finalName = o.name || result.companyName;
  try {
    const p = await prisma.prospect.create({
      data: {
        companyName: finalName,
        rawCompanyName: result.companyName !== finalName ? result.companyName : null,
        companyNameConfidence: o.confidence ?? null,
        companyNameNeedsReview: o.needsReview ?? false,
        website: result.website,
        address: result.address,
        phone: result.phone,
        googleMapsUrl: result.googleMapsUrl,
        city: result.city,
        searchCity: result.searchCity ?? null,
        googlePlaceId: result.placeId ?? null,
        industry: result.industry,
        source: result.source,
        leadScore: calculateLeadScore(result),
        importBatchId: o.batchId ?? null,
        workspaceId: o.workspaceId,
        reviewCount: result.reviewCount ?? null,
      },
      select: { id: true },
    });
    return { id: p.id, created: true };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // Déjà là : même nom + ville, ou même identifiant Google (enregistrée entre-temps sous un autre nom :
      // repêchage, autre ville du même travail, autre serveur). Archivée : null (jamais remise dans la liste)
      const existing = await prisma.prospect.findFirst({
        where: {
          workspaceId: o.workspaceId,
          archivedAt: null,
          OR: [{ companyName: finalName, city: result.city }, ...(result.placeId ? [{ googlePlaceId: result.placeId }] : [])],
        },
        select: { id: true },
      });
      return existing ? { id: existing.id, created: false } : null;
    }
    throw error;
  }
}

export async function processCity(
  ctx: CityContext,
  search: CitySearch,
  opts: { batchId?: string; dryRun?: boolean; /** Prospects déjà rattachés à cette découverte (villes précédentes) */ jobProspectIds?: Set<string> } = {}
): Promise<CityOutcome> {
  const words = tradeWords(ctx);
  const out: CityOutcome = { found: 0, created: [], known: [], reused: [], kept: [], rejections: [], drops: {}, perQuery: [], cancelled: false, errors: [] };
  // Recherches à ne pas mémoriser (un de leurs résultats n'a pas été enregistré ou vérifié) : la prochaine découverte les refait
  const failedQueries = new Set<string>();
  const drop = (stage: string) => { out.drops[stage] = (out.drops[stage] ?? 0) + 1; };
  const reject = (r: SearchResult, stage: string, reason: string) => {
    drop(stage);
    out.rejections.push({ companyName: r.companyName, city: r.city, stage, reason, data: r });
  };
  out.reused = [...new Set(search.skipped.flatMap((s) => s.prospectIds))];
  for (const e of search.queries) if (e.error) out.errors.push(`${e.query}: ${e.error}`);
  // Recherche Google des zones desservies : une ligne par motif (une clé refusée ferait sinon une ligne par recherche)
  for (const m of new Set(search.queries.map((e) => e.placesError).filter(Boolean))) out.errors.push(`Recherche Google (zones desservies) : ${m}`);

  // Dédoublonnage : même identifiant Google, sinon même nom dans la même ville ; on garde toutes les recherches qui l'ont trouvé
  const uniq = new Map<string, SearchResult>();
  for (const r of search.results) {
    const key = r.placeId ? `p:${r.placeId}` : `n:${nameCityKey(r.companyName, r.city)}`;
    const prev = uniq.get(key) ?? (r.placeId ? undefined : [...uniq.values()].find((u) => !u.placeId && nameCityKey(u.companyName, u.city) === nameCityKey(r.companyName, r.city)));
    if (prev) {
      prev._queries = [...new Set([...(prev._queries ?? []), ...(r._queries ?? [])])];
      if ((r._rank ?? 99) < (prev._rank ?? 99)) prev._rank = r._rank;
    } else uniq.set(key, { ...r, _queries: [...(r._queries ?? [])] });
  }
  const unique = [...uniq.values()];
  out.found = unique.length;
  out.drops.doublons_recherches = search.results.length - unique.length;

  await ctx.onPhase?.("Filtrage des résultats…");
  const existing = await loadExisting(ctx.workspaceId, ctx.ignoreExisting);
  const keptResults: { r: SearchResult; prospectId: string }[] = [];
  const fresh: { r: SearchResult; needsSiteProof?: boolean }[] = [];
  const seenPhones = new Set<string>();
  const seenSites = new Set<string>();
  for (const r of unique) {
    const ex = findExisting(existing, r);
    // Prospect déjà connu (même nom, téléphone ou site) sans identifiant Google : on le lui donne, pour que la
    // recherche Google des zones desservies ne rachète plus jamais sa fiche
    if (ex && r.placeId && !ex.placeId && !existing.byPlace.has(r.placeId) && !opts.dryRun) {
      try {
        await prisma.prospect.update({ where: { id: ex.id }, data: { googlePlaceId: r.placeId } });
        ex.placeId = r.placeId;
        existing.byPlace.set(r.placeId, ex);
      } catch (error) {
        console.error("[discovery] identifiant Google non enregistré :", error instanceof Error ? error.message : error);
      }
    }
    if (ex && opts.jobProspectIds?.has(ex.id)) {
      drop("deja_dans_cette_decouverte");
      keptResults.push({ r, prospectId: ex.id }); // la mémoire de la recherche garde ce qu'elle a apporté
      continue;
    }
    // Créé par CETTE découverte lors d'un essai interrompu (redémarrage) : il reste « nouveau » (une seule fois)
    if (ex && !ex.archived && opts.batchId && ex.batchId === opts.batchId) {
      keptResults.push({ r, prospectId: ex.id });
      if (out.created.includes(ex.id)) { drop("meme_tel_ou_site"); continue; }
      out.created.push(ex.id);
      out.kept.push({ name: r.companyName, phone: r.phone, city: r.city, searchCity: r.searchCity, website: r.website, placeId: r.placeId, prospectId: ex.id, known: false });
      continue;
    }
    if (ex) {
      if (ex.archived) { drop("archive"); continue; }
      // Déjà connu : gardé pour la campagne s'il est pertinent pour CE métier (filtres rapides)
      if (quickVerdict(r, ctx, words).keep) {
        out.known.push(ex.id);
        keptResults.push({ r, prospectId: ex.id });
        out.kept.push({ name: r.companyName, phone: r.phone, city: r.city, searchCity: r.searchCity, website: r.website, placeId: r.placeId, prospectId: ex.id, known: true });
      } else drop("connu_hors_metier");
      continue;
    }
    const ph = phoneKey(r.phone);
    const site = websiteKey(r.website);
    if ((ph && seenPhones.has(ph)) || (site && seenSites.has(site))) { drop("meme_tel_ou_site"); continue; }
    if (ph) seenPhones.add(ph);
    if (site) seenSites.add(site);
    const v = quickVerdict(r, ctx, words);
    if (!v.keep) { reject(r, v.stage, v.reason); continue; }
    fresh.push({ r, needsSiteProof: v.needsSiteProof });
  }

  // Nombre d'avis (Ciblage)
  const { minReviews, maxReviews } = ctx.settings;
  const afterReviews = fresh.filter(({ r }) => {
    if (minReviews == null && maxReviews == null) return true;
    const ok = r.reviewCount == null ? minReviews == null : !((minReviews != null && r.reviewCount < minReviews) || (maxReviews != null && r.reviewCount > maxReviews));
    if (!ok) reject(r, "nombre_avis", `${r.reviewCount ?? "?"} avis (Ciblage : ${minReviews ?? 0}–${maxReviews ?? "∞"})`);
    return ok;
  });

  // Visite du site (gratuit) : le métier doit apparaître sur le site ou dans le nom
  const tradeQuery = words.join(" ");
  const withSite = afterReviews.filter(({ r }) => r.website);
  const checked: { r: SearchResult }[] = afterReviews.filter(({ r }) => !r.website);
  // Arrêt demandé : plus de visite de site ; une catégorie générique non prouvée va aux rejets (repêchable), le reste est gardé
  const skipCheck = (batch: { r: SearchResult; needsSiteProof?: boolean }[]) => {
    for (const b of batch) {
      if (b.needsSiteProof) {
        reject(b.r, "verification_site", "Non vérifié : découverte arrêtée avant la visite du site");
        for (const q of b.r._queries ?? []) failedQueries.add(q);
      } else checked.push(b);
    }
  };
  for (let i = 0; i < withSite.length; i += 10) {
    const batch = withSite.slice(i, i + 10);
    if (ctx.isCancelled()) { out.cancelled = true; skipCheck(batch); continue; }
    await ctx.onPhase?.(`Vérification des sites web… (${i + 1}/${withSite.length})`);
    try {
      const res = await untilCancelled(checkRelevanceBatch(
        batch.map(({ r, needsSiteProof }) => ({
          companyName: r.companyName,
          website: r.website,
          googleCategory: r.googleCategory,
          mainCategory: r.mainCategory,
          // Catégorie générique : seuls les mots du MÉTIER comptent (pas la ville ni « entrepreneur »)
          searchKeyword: needsSiteProof ? tradeQuery : (r._searchQuery || tradeQuery),
          strictTrade: needsSiteProof,
        })),
        { positiveKeywords: ctx.settings.keywords, blockedKeywords: ctx.settings.blockedKeywords }
      ), ctx.isCancelled);
      batch.forEach((b, j) => {
        if (res[j]?.relevant === false) reject(b.r, b.needsSiteProof ? "categorie_generique" : "verification_site", res[j]?.reason || "Site sans rapport avec le métier");
        else checked.push(b);
      });
    } catch (error) {
      if (error instanceof CancelledError) { out.cancelled = true; skipCheck(batch); continue; }
      console.error("[discovery] vérification des sites en échec, résultats gardés :", error);
      checked.push(...batch);
    }
  }
  if (ctx.isCancelled()) out.cancelled = true;

  // Validation des noms (règles locales, puis IA seulement si douteux)
  await ctx.onPhase?.("Validation des noms…");
  const localChecked = checked.map(({ r }) => {
    const local = localCleanCompanyName(r.companyName);
    if (r.reviewCount != null && r.reviewCount >= 25) {
      return { r, local: { ...local, isValid: true, confidence: 1.0, needsReview: false, reason: `Auto-validé (${r.reviewCount} avis Google)` } };
    }
    return { r, local };
  });
  const afterLocal = localChecked.filter(({ r, local }) => {
    const ok = local.isValid || local.needsReview;
    if (!ok) reject(r, "nom_invalide", local.reason || "Nom d'entreprise invalide");
    return ok;
  });
  const needsAI = afterLocal.filter(({ local }) => !(local.confidence >= 0.85 && !local.needsReview));
  if (needsAI.length > 0 && !out.cancelled) {
    try {
      const ai = await validateCompanyNames(needsAI.map(({ r }) => ({ rawName: r.companyName, website: r.website, city: r.city, industry: r.industry })));
      needsAI.forEach((e, i) => { if (ai[i]) e.local = ai[i]; });
    } catch (error) {
      console.error("[discovery] validation IA des noms en échec, règles locales gardées :", error);
    }
  }

  // Enregistrement (toute la ville, même après « Arrêter » : les résultats payés ne sont plus jamais jetés)
  await ctx.onPhase?.(opts.dryRun ? "Calcul du résultat…" : "Enregistrement des prospects…");
  // Seulement par le serveur qui a encore la ville (un autre a pu la reprendre pendant la validation des noms)
  if (!opts.dryRun) await ctx.assertOwner?.();
  for (const { r, local } of afterLocal) {
    if (!local.isValid && !local.needsReview) { reject(r, "nom_invalide", local.reason || "Nom refusé par la validation"); continue; }
    if (opts.dryRun) {
      out.kept.push({ name: local.cleanName || r.companyName, phone: r.phone, city: r.city, searchCity: r.searchCity, website: r.website, placeId: r.placeId, known: false });
      continue;
    }
    try {
      const saved = await createProspectFromResult(r, { workspaceId: ctx.workspaceId, batchId: opts.batchId, name: local.cleanName || r.companyName, confidence: local.confidence, needsReview: local.needsReview });
      if (!saved) { drop("archive"); continue; }
      if (saved.created) out.created.push(saved.id);
      else out.known.push(saved.id);
      keptResults.push({ r, prospectId: saved.id });
      out.kept.push({ name: local.cleanName || r.companyName, phone: r.phone, city: r.city, searchCity: r.searchCity, website: r.website, placeId: r.placeId, prospectId: saved.id, known: !saved.created });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erreur inconnue";
      console.error(`[discovery] enregistrement de « ${r.companyName} » en échec :`, error);
      out.errors.push(`${r.companyName}: ${message}`);
      // Ses recherches ne sont pas mémorisées : la prochaine découverte la retrouvera
      for (const q of r._queries ?? []) failedQueries.add(q);
    }
  }

  // Ce que chaque recherche a apporté (mémoire : une recherche refaite dans 30 jours réutilise ces prospects)
  const byQuery = new Map<string, string[]>();
  for (const { r, prospectId } of keptResults) for (const q of r._queries ?? []) byQuery.set(q, [...(byQuery.get(q) ?? []), prospectId]);
  // Passe Google seule d'une recherche en mémoire : jamais mémorisée (la recherche Outscraper n'a pas été refaite)
  out.perQuery = search.queries.filter((q) => q.kind !== "places" && !q.error && !q.truncated && !failedQueries.has(q.query)).map((q) => ({ query: q.query, received: q.received, keptIds: [...new Set(byQuery.get(q.query) ?? [])] }));
  out.created = [...new Set(out.created)];
  out.known = [...new Set(out.known)];
  return out;
}
