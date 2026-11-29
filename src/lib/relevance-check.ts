import * as cheerio from "cheerio";

/**
 * Relevance checker: scrapes prospect website and uses smart local logic
 * to determine if the business matches the user's targeting keywords.
 *
 * 100% gratuit — 0 token AI.
 *
 * Logic:
 * 1. Scrape the homepage (title, description, headings, paragraphs)
 * 2. Score the content against positive keywords (from targeting settings)
 * 3. Score the content against negative/blocked keywords
 * 4. If negative score > positive score → irrelevant
 * 5. If site has enough content but 0 positive matches → irrelevant
 * 6. Uses word proximity: "vitre" near "auto" = negative, "vitre" near "nettoyage" = positive
 */

const SCRAPE_TIMEOUT_MS = 8000;

interface RelevanceInput {
  companyName: string;
  website?: string;
  googleCategory?: string;
  /** Catégorie principale Google (les mots bloqués ne regardent qu'elle, pas les catégories secondaires) */
  mainCategory?: string;
  searchKeyword: string;
  /** Catégorie générique (« Entrepreneur général ») : le métier doit être prouvé par le site ou le nom, pas par la catégorie */
  strictTrade?: boolean;
}

interface RelevanceResult {
  relevant: boolean;
  reason: string;
}

interface RelevanceConfig {
  positiveKeywords: string[];  // from targeting settings (keywords)
  blockedKeywords: string[];   // from targeting settings (blockedKeywords)
}

// ─── Common false-positive industries by context ───
// When these words appear near a keyword word, it signals a different industry
const CONTEXT_NEGATIVE_SIGNALS: Record<string, string[]> = {
  "vitre": ["auto", "automobile", "véhicule", "vehicule", "voiture", "car", "pare-brise", "windshield", "teint", "tint", "pellicule", "film", "wrap", "carrosserie", "body shop", "débosselage", "installation", "remplacement", "replacement"],
  "vitres": ["auto", "automobile", "véhicule", "vehicule", "voiture", "car", "pare-brise", "windshield", "teint", "tint", "pellicule", "film", "wrap", "carrosserie", "body shop", "débosselage", "installation", "remplacement", "replacement"],
  "window": ["tint", "tinting", "film", "auto", "automotive", "vehicle", "car", "windshield", "replacement", "installation"],
  "nettoyage": ["auto", "automobile", "véhicule", "voiture", "conduit", "ventilation", "cheminée", "drain", "fosse", "septique"],
  "cleaning": ["auto", "automotive", "vehicle", "car", "duct", "hvac", "chimney"],
  "lavage": ["auto", "automobile", "voiture", "lave-auto", "car wash"],
  "washing": ["car", "auto", "vehicle", "pressure"],
  "peinture": ["auto", "automobile", "carrosserie", "body shop"],
  "painting": ["auto", "automotive", "body shop"],
  "gouttière": ["toiture", "couvreur", "bardeau", "shingle"],
  "gutter": ["roofing", "shingle", "siding"],
};

/** Scrape homepage and extract meaningful text */
async function scrapeHomepageText(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; LeadNovaBot/1.0)",
        "Accept": "text/html",
        "Accept-Language": "fr,en",
      },
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
      redirect: "follow",
    });
    if (!res.ok) return "";
    const html = await res.text();
    const $ = cheerio.load(html);

    $("script, style, noscript, iframe, svg").remove();

    const parts: string[] = [];

    const title = $("title").text().trim();
    if (title) parts.push(title);

    const metaDesc = $('meta[name="description"]').attr("content")?.trim();
    if (metaDesc) parts.push(metaDesc);

    const ogDesc = $('meta[property="og:description"]').attr("content")?.trim();
    if (ogDesc && ogDesc !== metaDesc) parts.push(ogDesc);

    $("h1, h2, h3").each((_, el) => {
      const text = $(el).text().trim();
      if (text && text.length < 200) parts.push(text);
    });

    $("p, li").slice(0, 20).each((_, el) => {
      const text = $(el).text().trim();
      if (text && text.length > 10 && text.length < 500) parts.push(text);
    });

    $("footer").each((_, el) => {
      const text = $(el).text().trim().slice(0, 300);
      if (text) parts.push(text);
    });

    return parts.join(" ").toLowerCase().slice(0, 4000);
  } catch {
    return "";
  }
}

// ─── Scoring logic ───

const STOP_WORDS = new Set([
  "de", "du", "des", "le", "la", "les", "et", "en", "à", "au", "aux",
  "un", "une", "près", "région", "pour", "par", "avec", "dans", "sur",
  "the", "and", "in", "of", "for", "with", "on", "at", "to", "is", "are",
  "service", "services", "entreprise", "company",
]);

/** Extract meaningful words from a phrase */
function extractWords(phrase: string): string[] {
  return phrase
    .toLowerCase()
    .split(/[\s,;.!?/()\-–—]+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/** Count how many times words from a keyword appear in the text */
function scoreKeywordMatch(text: string, keyword: string): number {
  const words = extractWords(keyword);
  let score = 0;
  for (const word of words) {
    // Count occurrences (more = stronger signal)
    const regex = new RegExp(word, "gi");
    const matches = text.match(regex);
    if (matches) {
      score += matches.length;
    }
  }
  // Bonus: full phrase match (much stronger signal)
  if (text.includes(keyword.toLowerCase())) {
    score += 10;
  }
  return score;
}

/** Check if a keyword word appears near a negative context word (within ~100 chars) */
function hasNegativeContext(text: string, keywordWords: string[]): { found: boolean; signal: string } {
  for (const kwWord of keywordWords) {
    const negatives = CONTEXT_NEGATIVE_SIGNALS[kwWord];
    if (!negatives) continue;

    // Find positions of the keyword word in the text
    const kwRegex = new RegExp(kwWord, "gi");
    let kwMatch;
    while ((kwMatch = kwRegex.exec(text)) !== null) {
      const pos = kwMatch.index;
      // Check nearby text (100 chars before and after)
      const nearby = text.slice(Math.max(0, pos - 100), pos + kwWord.length + 100);
      for (const neg of negatives) {
        if (nearby.includes(neg)) {
          return { found: true, signal: `"${kwWord}" près de "${neg}"` };
        }
      }
    }
  }
  return { found: false, signal: "" };
}

/** Check a single prospect's relevance */
function foldForMatch(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Mot ou expression entière, sans accents (« bâtiment » ne trouve pas « bâtiments » dans un autre mot). */
function containsWholePhraseFolded(text: string, phrase: string): boolean {
  const p = foldForMatch(phrase).trim();
  if (!p) return false;
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(foldForMatch(text));
}

function checkSingleRelevance(
  input: RelevanceInput,
  siteText: string,
  config: RelevanceConfig
): RelevanceResult {
  const nameLower = input.companyName.toLowerCase();
  const urlLower = (input.website || "").toLowerCase().replace(/https?:\/\//, "").replace(/www\./, "");
  const allText = `${siteText} ${nameLower} ${urlLower}`;

  // If no site content and no config, keep it
  if (!siteText && config.positiveKeywords.length === 0 && config.blockedKeywords.length === 0) {
    return { relevant: true, reason: "Pas de données pour vérifier" };
  }

  // ─── Build English service keywords from the search query ───
  // This handles cases where positiveKeywords are in French but sites are in English
  const QUERY_TO_ENGLISH_KEYWORDS: Record<string, string[]> = {
    "window": ["window", "glass", "pane"],
    "clean": ["clean", "wash", "janitorial", "maid"],
    "pressure": ["pressure wash", "power wash", "soft wash"],
    "gutter": ["gutter", "eavestrough", "downspout", "rain"],
    "fence": ["fence", "fencing", "gate", "deck", "railing"],
    "roof": ["roof", "roofing", "shingle", "gutters"],
    "siding": ["siding", "exterior", "cladding", "vinyl", "hardie"],
    "paving": ["paving", "paver", "asphalt", "concrete", "driveway", "interlock"],
    "renovation": ["renovation", "remodel", "general contractor", "home improvement", "construction"],
    "demolition": ["demolition", "demo", "deconstruction", "excavat", "tear down"],
    "detailing": ["detailing", "auto detail", "car detail", "ceramic coat", "paint correction"],
    "couvreur": ["roof", "roofing", "shingle"],
    "clôture": ["fence", "fencing"],
    "lavage": ["wash", "clean", "pressure"],
    "nettoyage": ["clean", "wash", "janitorial"],
    "gouttière": ["gutter", "eavestrough"],
    "revêtement": ["siding", "exterior", "cladding"],
    "pavé": ["paving", "paver", "interlock"],
    "rénovation": ["renovation", "remodel", "contractor"],
    "démolition": ["demolition", "demo", "tear down"],
    "immobilier": ["property management", "real estate", "rental", "landlord", "apartment", "building"],
    "gestion": ["management", "property", "rental"],
    "locati": ["rental", "lease", "tenant", "landlord"],
  };

  // Extract English keywords from the search query
  const searchQueryLower = (input.searchKeyword || "").toLowerCase();
  const englishServiceKeywords: string[] = [];
  for (const [trigger, keywords] of Object.entries(QUERY_TO_ENGLISH_KEYWORDS)) {
    if (searchQueryLower.includes(trigger)) {
      englishServiceKeywords.push(...keywords);
    }
  }
  // Also add the raw search query words as keywords
  const rawQueryWords = searchQueryLower.split(/[\s,]+/).filter(w => w.length > 3);
  englishServiceKeywords.push(...rawQueryWords);

  // Merge with positive keywords for a bilingual check
  const allPositiveKeywords = [...config.positiveKeywords, ...englishServiceKeywords];

  // ─── Step 1: Check blocked keywords (explicit user exclusions) ───
  // Nom de l'entreprise, catégorie Google et adresse du site seulement, en mot entier.
  // Avant : n'importe où dans le texte du site, en sous-chaîne → « bâtiment » rejetait presque tous
  // les entrepreneurs québécois (« Régie du bâtiment du Québec » / licence RBQ affichée sur le site).
  // Catégorie PRINCIPALE seulement : une catégorie secondaire (« Fournisseur de matériaux de construction ») ne bloque plus un couvreur
  const identityText = `${input.companyName} ${input.mainCategory ?? input.googleCategory ?? ""}`;
  for (const blocked of config.blockedKeywords) {
    if (containsWholePhraseFolded(identityText, blocked)) {
      return { relevant: false, reason: `Mot bloqué trouvé: "${blocked}"` };
    }
    // Also check URL
    const blockedSlug = foldForMatch(blocked).replace(/[^a-z0-9]+/g, "");
    if (blockedSlug.length >= 5 && foldForMatch(urlLower).replace(/[^a-z0-9]+/g, "").includes(blockedSlug)) {
      return { relevant: false, reason: `Mot bloqué dans l'URL: "${blocked}"` };
    }
  }

  // ─── Step 2: Score positive keywords vs search keyword context ───
  let positiveScore = 0;
  let bestPositiveMatch = "";
  for (const kw of allPositiveKeywords) {
    const s = scoreKeywordMatch(allText, kw);
    if (s > positiveScore) {
      positiveScore = s;
      bestPositiveMatch = kw;
    }
  }

  // ─── Step 3: Check for negative context (word proximity) ───
  const searchWords = extractWords(input.searchKeyword);
  const negContext = hasNegativeContext(allText, searchWords);

  if (negContext.found) {
    // Negative context detected — is it stronger than positive signal?
    if (positiveScore < 5) {
      return { relevant: false, reason: `Contexte négatif: ${negContext.signal}` };
    }
    // Has some positive signal too — could be a mixed business, keep but flag
  }

  // ─── Step 4: If we have enough site content, check keyword presence ───
  if (siteText.length > 200) {
    // Check if ANY positive keyword (FR or EN) appears on the site
    const phraseMatch = allPositiveKeywords.some((kw) => {
      const kwLower = kw.toLowerCase();
      if (siteText.includes(kwLower)) return true;
      if (allText.includes(kwLower)) return true;
      return false;
    });

    if (!phraseMatch) {
      // No full phrase — check partial word matches (at least 1 word from any keyword)
      const wordMatch = allPositiveKeywords.some((kw) => {
        const words = extractWords(kw);
        return words.some((w) => w.length > 3 && siteText.includes(w));
      });

      if (!wordMatch) {
        // Also check company name + Google category
        const nameIndustry = `${nameLower} ${input.strictTrade ? "" : (input.googleCategory || "").toLowerCase()}`;
        const nameMatch = allPositiveKeywords.some((kw) => {
          const words = extractWords(kw);
          return words.some((w) => w.length > 3 && nameIndustry.includes(w));
        });

        if (!nameMatch) {
          return { relevant: false, reason: "No service keywords found on site or in company name" };
        }
      }
    }
  } else if (!siteText || siteText.length <= 200) {
    // No site content — check name + Google category only
    const nameIndustry = `${nameLower} ${input.strictTrade ? "" : (input.googleCategory || "").toLowerCase()}`;
    const nameMatch = allPositiveKeywords.some((kw) => {
      const words = extractWords(kw);
      return words.some((w) => w.length > 3 && nameIndustry.includes(w));
    });

    if (!nameMatch) {
      return { relevant: false, reason: "Company name/category doesn't match target service" };
    }
  }

  // ─── Step 5: Check URL for unrelated business signals ───
  // URLs often reveal the true nature (e.g. "esthetiqueauto.fr")
  const urlWords = urlLower.replace(/[.\-_/]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  for (const kwWord of searchWords) {
    const negatives = CONTEXT_NEGATIVE_SIGNALS[kwWord];
    if (!negatives) continue;
    for (const neg of negatives) {
      const negClean = neg.replace(/\s+/g, "");
      if (urlLower.includes(negClean)) {
        return { relevant: false, reason: `URL indique un autre domaine: "${neg}"` };
      }
    }
  }

  return { relevant: true, reason: positiveScore > 0 ? `Match: "${bestPositiveMatch}" (score: ${positiveScore})` : "Passed all checks" };
}

/** Batch check relevance. Scrapes websites and checks locally (0 tokens). */
export async function checkRelevanceBatch(
  inputs: RelevanceInput[],
  config?: RelevanceConfig
): Promise<RelevanceResult[]> {
  if (inputs.length === 0) return [];

  const effectiveConfig: RelevanceConfig = config || { positiveKeywords: [], blockedKeywords: [] };

  // Scrape websites in parallel (max 5 concurrent)
  const siteTexts: string[] = [];
  const CONCURRENCY = 5;
  for (let i = 0; i < inputs.length; i += CONCURRENCY) {
    const batch = inputs.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map((inp) => inp.website ? scrapeHomepageText(inp.website) : Promise.resolve(""))
    );
    siteTexts.push(...results);
  }

  return inputs.map((input, i) => checkSingleRelevance(input, siteTexts[i], effectiveConfig));
}
