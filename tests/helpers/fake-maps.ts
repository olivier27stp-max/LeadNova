/**
 * Google Maps (Outscraper) et sites web SIMULÉS pour les tests de la découverte.
 *
 * Le monde simulé ressemble au cas réel « toiture à Drummondville » :
 *  - des couvreurs dans la ville (dont le secteur Saint-Nicéphore, localité Google différente) ;
 *  - une partie n'apparaît QUE pour la catégorie Google (« Entrepreneur en toiture »), pas pour « toiture » ou « couvreur » ;
 *  - des couvreurs dans les municipalités voisines (Saint-Lucien, Saint-Cyrille-de-Wendover, Wickham) ;
 *  - des entrepreneurs inscrits en « Entrepreneur général » (nom ou site qui prouvent le métier… ou pas) ;
 *  - du bruit : fournisseurs de matériaux qui sortent sur « toiture » et « bardeaux ».
 * Chaque recherche renvoie 20 résultats au plus, dans un ordre propre à la formulation (comme Google).
 */

export interface Biz {
  name: string;
  /** Localité de recherche (ville ou municipalité voisine) */
  zone: string;
  /** Localité Google renvoyée (ex. « Saint-Nicéphore » pour un secteur de Drummondville) */
  city: string;
  category: string;
  subtypes?: string;
  /** Formulations pour lesquelles l'entreprise sort (sans accents, minuscules) */
  terms: string[];
  phone: string;
  website?: string;
  siteText?: string;
  reviews: number;
  /** Vrai couvreur (liste de référence) */
  roofer: boolean;
}

const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

const SURNAMES = [
  "Tremblay", "Gagnon", "Bouchard", "Gauthier", "Morin", "Lavoie", "Fortin", "Ouellet", "Pelletier", "Bélanger",
  "Lévesque", "Bergeron", "Leblanc", "Paquette", "Girard", "Simard", "Boucher", "Caron", "Cloutier", "Dubé",
  "Poirier", "Fournier", "Lapointe", "Leclerc", "Lefebvre", "Poulin", "Thibault", "Nadeau", "Mercier", "Lambert",
  "Rousseau", "Bédard", "Grenier", "Hébert", "Lacroix", "Vachon", "Brassard", "Desrosiers", "Allard", "Labbé",
];
const ROOF_TEXT =
  "Couvreur résidentiel et commercial. Réfection de toiture, bardeaux d'asphalte, toit plat en membrane élastomère, " +
  "réparation de fuites et inspection de toiture. Licence RBQ, estimation gratuite, garantie de 10 ans sur la main-d'œuvre. " +
  "Notre équipe de couvreurs intervient rapidement partout dans la région.";

/** Le monde simulé du test (déterministe). */
export function roofingWorld(): Biz[] {
  const world: Biz[] = [];
  let n = 0;
  const phone = () => `819-4${String(10 + (n % 90)).padStart(2, "0")}-${String(1000 + n * 37).slice(-4)}`;
  // 34 couvreurs dans la zone Drummondville, dont 4 au secteur Saint-Nicéphore
  for (let i = 0; i < 34; i++, n++) {
    const visibility = [["toiture", "couvreur"], ["couvreur"], ["toiture", "bardeaux"], []][i % 4];
    const surname = SURNAMES[i];
    world.push({
      name: i % 3 === 0 ? `Couvreur ${surname} inc.` : `Toitures ${surname}`,
      zone: "Drummondville",
      city: i >= 30 ? "Saint-Nicéphore" : "Drummondville",
      category: "Entrepreneur en toiture",
      subtypes: "Couvreur",
      terms: [...visibility, "entrepreneur en toiture", "roofing"],
      phone: phone(),
      website: i % 5 === 4 ? undefined : `https://toit-${fold(surname)}.ca`,
      siteText: ROOF_TEXT,
      reviews: 10 + i * 3,
      roofer: true,
    });
  }
  // Couvreurs des municipalités voisines
  const neighbours: [string, string][] = [["Saint-Lucien", "Allard"], ["Saint-Lucien", "Labbé"], ["Saint-Cyrille-de-Wendover", "Vachon"], ["Saint-Cyrille-de-Wendover", "Brassard"], ["Wickham", "Desrosiers"]];
  for (const [zone, surname] of neighbours) {
    n++;
    world.push({
      name: `Toitures ${surname} et fils`, zone, city: zone, category: "Entrepreneur en toiture", terms: ["toiture", "entrepreneur en toiture", "roofing"],
      phone: phone(), website: `https://${fold(surname)}-toitures.ca`, siteText: ROOF_TEXT, reviews: 30, roofer: true,
    });
  }
  // « Entrepreneur général » : le nom prouve le métier / le site le prouve / rien ne le prouve
  n++;
  world.push({ name: "Toitures Générales Laroche", zone: "Drummondville", city: "Drummondville", category: "Entrepreneur général", terms: ["toiture", "entrepreneur en toiture"], phone: phone(), reviews: 40, roofer: true });
  n++;
  world.push({ name: "Construction Beaulieu", zone: "Drummondville", city: "Drummondville", category: "Entrepreneur général", terms: ["toiture"], phone: phone(), website: "https://constructionbeaulieu.ca", siteText: ROOF_TEXT, reviews: 18, roofer: true });
  n++;
  world.push({
    name: "Rénovations Gagné", zone: "Drummondville", city: "Drummondville", category: "Entrepreneur général", terms: ["toiture"], phone: phone(), website: "https://renogagne.ca",
    siteText: "Cuisines et salles de bain sur mesure, armoires, comptoirs de quartz et céramique. Design intérieur clé en main pour votre maison, du plan 3D jusqu'à la livraison. Plus de 20 ans d'expérience dans la région, estimation gratuite.",
    reviews: 22, roofer: false,
  });
  // Bruit : fournisseurs de matériaux (sortent sur « toiture » et « bardeaux »)
  for (let i = 0; i < 12; i++, n++) {
    world.push({
      name: `Matériaux ${SURNAMES[39 - i]} ${i}`, zone: "Drummondville", city: "Drummondville", category: "Fournisseur de matériaux de construction",
      terms: ["toiture", "bardeaux"], phone: phone(), website: `https://materiaux-${i}.ca`, siteText: "Quincaillerie et centre de rénovation. Bois, peinture, outils.", reviews: 50, roofer: false,
    });
  }
  return world;
}

export interface FakeMaps {
  /** Recherches Outscraper reçues (requête + saut) */
  calls: { query: string; skip: number; limit: number }[];
  /** Relectures gratuites de recherches « en attente » (identifiants) */
  polls: string[];
  /** Résultats facturés (nombre total renvoyé par Outscraper) */
  billed(): number;
  restore(): void;
}

/**
 * Remplace fetch : Outscraper simulé + sites web simulés.
 * `respond` permet de forcer une réponse (402, 200 sans données…) pour une recherche donnée.
 */
export function installFakeMaps(
  world: Biz[],
  opts: { respond?: (query: string, skip: number) => Response | null; ignoreSkip?: boolean; /** Relecture d'une recherche « Pending » (/requests/{id}) */ poll?: (id: string) => Response } = {}
): FakeMaps {
  const original = globalThis.fetch;
  const calls: FakeMaps["calls"] = [];
  const polls: string[] = [];
  let billed = 0;
  const zones = [...new Set(world.map((b) => b.zone)), "Saint-Germain-de-Grantham", "Notre-Dame-du-Bon-Conseil", "Saint-Théodore-d'Acton", "Victoriaville", "Saguenay"]
    .sort((a, b) => b.length - a.length);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://api.outscraper.cloud/requests/")) {
      const id = decodeURIComponent(url.split("/requests/")[1] ?? "");
      polls.push(id);
      return opts.poll ? opts.poll(id) : Response.json({ id, status: "Pending" });
    }
    if (url.startsWith("https://api.outscraper.cloud/")) {
      const u = new URL(url);
      const raw = u.searchParams.get("query") || "";
      const q = fold(raw);
      const skip = opts.ignoreSkip ? 0 : Number(u.searchParams.get("skipPlaces") || 0);
      const limit = Number(u.searchParams.get("limit") || 20);
      calls.push({ query: raw, skip, limit });
      const forced = opts.respond?.(raw, skip);
      if (forced) return forced;
      const zone = zones.find((z) => q.includes(fold(z)));
      const term = zone ? q.replace(fold(zone), " ") : q;
      const hits = world
        .filter((b) => b.zone === zone && b.terms.some((t) => term.includes(t)))
        .sort((a, b) => hash(term + a.name) - hash(term + b.name));
      const page = hits.slice(skip, skip + limit);
      billed += page.length;
      return Response.json({
        data: [page.map((b) => ({
          name: b.name, city: b.city, phone: b.phone, website: b.website, full_address: `1 rue Principale, ${b.city}, QC`,
          type: b.category, subtypes: b.subtypes, reviews: b.reviews, place_id: `place_${fold(b.name).replace(/[^a-z0-9]/g, "")}`,
          location_link: `https://maps.google.com/?cid=${hash(b.name)}`,
        }))],
      });
    }
    const site = world.find((b) => b.website && url.startsWith(b.website));
    if (site) {
      return new Response(`<html><head><title>${site.name}</title></head><body><h1>${site.name}</h1><p>${site.siteText ?? ""}</p><p>${site.siteText ?? ""}</p></body></html>`, {
        status: 200, headers: { "content-type": "text/html" },
      });
    }
    return new Response("introuvable", { status: 404 });
  }) as typeof fetch;
  return {
    calls,
    polls,
    billed: () => billed,
    restore: () => { globalThis.fetch = original; },
  };
}
