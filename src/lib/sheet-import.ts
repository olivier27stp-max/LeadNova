// Import d'une liste (CSV, Excel, Google Sheets) : lecture des colonnes et nettoyage des lignes.
// Module pur, utilisé par l'interface (aperçu) et par le serveur (nettoyage avant écriture).

export const MAX_IMPORT_ROWS = 5000;

export const IMPORT_FIELDS = [
  { key: "companyName", label: "Entreprise" },
  { key: "ownerName", label: "Nom du contact" },
  { key: "firstName", label: "Prénom du contact" },
  { key: "lastName", label: "Nom de famille" },
  { key: "ownerRole", label: "Poste du contact" },
  { key: "email", label: "Courriel" },
  { key: "phone", label: "Téléphone" },
  { key: "website", label: "Site web" },
  { key: "city", label: "Ville" },
  { key: "address", label: "Adresse" },
  { key: "industry", label: "Industrie" },
  { key: "reviewCount", label: "Nombre d'avis Google" },
  { key: "googleMapsUrl", label: "Lien Google Maps" },
  { key: "linkedinUrl", label: "LinkedIn" },
  { key: "notes", label: "Notes" },
] as const;

export type ImportField = (typeof IMPORT_FIELDS)[number]["key"];
/** Champ choisi pour chaque colonne du fichier ("" = ignorée). Seules les notes acceptent plusieurs colonnes. */
export type ColumnMapping = (ImportField | "")[];

export interface ImportProspect {
  companyName: string;
  ownerName: string | null;
  ownerFirstName: string | null;
  ownerRole: string | null;
  email: string | null;
  secondaryEmail: string | null;
  phone: string | null;
  website: string | null;
  city: string | null;
  address: string | null;
  industry: string | null;
  reviewCount: number | null;
  googleMapsUrl: string | null;
  linkedinUrl: string | null;
  notes: string | null;
}

/** Minuscules, sans accents ni ponctuation : « N° de téléphone » → « n de telephone » */
export const foldText = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i;
const EMAIL_FIND_RE = /[^\s@<>(),;:"|/]+@[^\s@<>(),;:"|/]+\.[a-z]{2,}/gi;
const MAPS_RE = /google\.[a-z.]+\/maps|maps\.google|maps\.app\.goo|goo\.gl\/maps/i;
const WEBSITE_RE = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}([/?#]\S*)?$/i;
const PHONE_RE = /^\+?[\d\s().\-–/]{7,}(\s*(ext|poste|x|#)\.?\s*\d+)?$/i;
const isPhone = (v: string) => {
  const digits = v.replace(/(ext|poste|x|#).*$/i, "").replace(/\D/g, "").length;
  return PHONE_RE.test(v) && digits >= 7 && digits <= 15;
};

// Titres reconnus, du plus sûr au plus vague (titre complet, sans accents)
const EXACT: Record<ImportField, string[]> = {
  companyName: ["entreprise", "nom entreprise", "nom de l entreprise", "nom d entreprise", "compagnie", "nom compagnie", "nom de la compagnie", "company", "company name", "business", "business name", "organization", "organization name", "organisation", "raison sociale", "societe", "client", "account name", "title", "titre"],
  ownerName: ["contact", "nom du contact", "nom contact", "contact name", "full name", "nom complet", "proprietaire", "owner", "owner name", "nom du proprietaire", "dirigeant", "personne contact", "personne ressource", "prenom et nom", "nom et prenom"],
  firstName: ["prenom", "first name", "firstname", "given name", "prenom du contact"],
  lastName: ["nom de famille", "last name", "lastname", "surname", "family name"],
  ownerRole: ["poste", "job title", "fonction", "role", "position", "titre du poste"],
  email: ["courriel", "email", "e mail", "mail", "adresse courriel", "adresse email", "email address", "email 1", "courriel 1", "work email"],
  phone: ["telephone", "tel", "phone", "phone number", "numero de telephone", "numero", "no de telephone", "n de telephone", "cellulaire", "cell", "mobile", "phone 1", "telephone 1"],
  website: ["site web", "site", "website", "web", "url", "site internet", "domain", "domaine", "company website"],
  city: ["ville", "city", "municipalite", "town"],
  address: ["adresse", "address", "full address", "adresse complete", "rue", "street", "street address", "location"],
  industry: ["industrie", "industry", "secteur", "secteur d activite", "categorie", "category", "domaine d activite", "type d entreprise", "metier", "niche"],
  reviewCount: ["avis", "nombre d avis", "nb avis", "nb d avis", "reviews", "review count", "reviews count", "number of reviews", "nombre d avis google"],
  googleMapsUrl: ["google maps", "google maps url", "lien google maps", "maps url", "maps link", "url google maps", "google maps link"],
  linkedinUrl: ["linkedin", "linkedin url", "person linkedin url", "profil linkedin", "lien linkedin"],
  notes: ["notes", "note", "commentaire", "commentaires", "comments", "remarque", "remarques", "description"],
};

// Mots contenus dans un titre plus long (« Courriel principal », « Téléphone bureau »)
const CONTAINS: [ImportField, RegExp][] = [
  ["googleMapsUrl", /\bmaps\b/],
  ["linkedinUrl", /\blinkedin\b/],
  ["email", /^(?!.*\b(status|statut|source|confidence|verif\w*|valid\w*|opt)\b).*\b(courriel|email|mail)\b/],
  ["phone", /^(?!.*\b(status|statut|type|source)\b).*\b(telephone|phone|cellulaire|mobile|tel)\b/],
  ["website", /^(?!.*\b(facebook|instagram|twitter|logo|image|photo)\b).*\b(website|site)\b/],
  ["companyName", /^(?!.*\b(size|taille|city|ville|address|adresse|country|pays|state|phone|linkedin|type|id|revenue|email)\b).*\b(entreprise|compagnie|company|business)\b/],
  ["city", /\b(ville|city)\b/],
  ["address", /\b(adresse|address)\b/],
  ["industry", /\b(industrie|industry|secteur|categorie|category)\b/],
];

/** Devine le champ de chaque colonne : titre exact, puis titre approchant, puis contenu des cellules. */
export function guessMapping(columns: string[], rows: string[][]): ColumnMapping {
  const mapping: ColumnMapping = columns.map(() => "");
  const used = new Set<ImportField>();
  const set = (i: number, field: ImportField) => {
    if (mapping[i] || (field !== "notes" && used.has(field))) return;
    mapping[i] = field;
    used.add(field);
  };
  const titles = columns.map(foldText);

  // Pour chaque champ, le premier synonyme présent gagne (« entreprise » avant « titre »)
  for (const { key } of IMPORT_FIELDS) {
    for (const alias of EXACT[key]) titles.forEach((h, i) => { if (h === alias) set(i, key); });
  }
  for (const [field, re] of CONTAINS) titles.forEach((h, i) => { if (re.test(h)) set(i, field); });

  // « Nom » / « Name » : nom de famille à côté d'un prénom, contact à côté d'une entreprise, sinon l'entreprise
  titles.forEach((h, i) => {
    if (h !== "nom" && h !== "name") return;
    if (used.has("firstName")) set(i, "lastName");
    else if (used.has("companyName")) set(i, "ownerName");
    else set(i, "companyName");
  });

  // Titre inconnu : on regarde le contenu (au moins 60 % des cellules remplies)
  const sample = rows.slice(0, 100);
  columns.forEach((_, i) => {
    if (mapping[i]) return;
    const cells = sample.map((r) => (r[i] ?? "").trim()).filter(Boolean);
    if (!cells.length) return;
    const mostly = (test: (v: string) => boolean) => cells.filter(test).length / cells.length >= 0.6;
    if (mostly((v) => EMAIL_RE.test(v))) set(i, "email");
    else if (mostly((v) => MAPS_RE.test(v))) set(i, "googleMapsUrl");
    else if (mostly((v) => /linkedin\.com\//i.test(v))) set(i, "linkedinUrl");
    else if (mostly((v) => isPhone(v) && v.replace(/\D/g, "").length >= 10)) set(i, "phone");
    else if (!/facebook|instagram|image|photo|logo/.test(titles[i]) && mostly((v) => WEBSITE_RE.test(v) && !/facebook\.|instagram\./i.test(v))) set(i, "website");
  });

  // Colonne non reconnue : gardée dans les notes plutôt que perdue
  columns.forEach((_, i) => {
    if (!mapping[i] && sample.some((r) => (r[i] ?? "").trim())) mapping[i] = "notes";
  });
  return mapping;
}

/** Sépare titres et données. Sans ligne de titres (1re ligne avec un courriel, un téléphone ou un site), les colonnes sont numérotées. */
export function splitHeader(table: unknown[][]): { columns: string[]; rows: string[][] } {
  const clean = table
    .map((r) => Array.from(r, (c) => (c == null ? "" : String(c).trim())))
    .filter((r) => r.some(Boolean));
  if (!clean.length) return { columns: [], rows: [] };
  const width = clean.reduce((m, r) => Math.max(m, r.length), 0);
  const first = clean[0];
  const isData = first.some((c) => EMAIL_RE.test(c) || isPhone(c) || /^(https?:\/\/|www\.)/i.test(c));
  return {
    columns: Array.from({ length: width }, (_, i) => (!isData && first[i]) || `Colonne ${i + 1}`),
    rows: isData ? clean : clean.slice(1),
  };
}

/** Texte d'un fichier CSV : UTF-8 (ou UTF-16), sinon Windows-1252 (Excel en français), pour garder les accents. */
export function decodeCsv(buffer: ArrayBuffer): string {
  const head = new Uint8Array(buffer.slice(0, 2));
  if (head[0] === 0xff && head[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

function formatPhone(v: string): string {
  const digits = v.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return /^[\d\s().+\-–/]+$/.test(v) && digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : v;
}

// « Service à la clientèle », « Info »… : jamais « Bonjour Service, »
const NOT_A_PERSON = /\b(service|clientele|info|information|bureau|office|admin\w*|reception|ventes?|sales|contact|equipe|team|direction|inc|ltee|enr|aucun|inconnu|na)\b/;
const HONORIFIC = /^(m|mr|mme|mrs|ms|mlle|dr|monsieur|madame)\.?\s+/i;

/** Prénom pour {{contact_name}} ; null si le nom n'est pas clairement celui d'une personne. */
export function firstNameOf(fullName: string): string | null {
  const name = fullName.includes(",") ? fullName.split(",").reverse().join(" ").trim() : fullName.trim();
  if (HONORIFIC.test(name) && name.replace(HONORIFIC, "").trim().split(/\s+/).length < 2) return null; // « M. Tremblay »
  const parts = name.replace(HONORIFIC, "").trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 4 || NOT_A_PERSON.test(foldText(name))) return null;
  return /^\p{L}[\p{L}'’-]+$/u.test(parts[0]) ? parts[0] : null;
}

const MAX_LEN = 500;
const text = (v: unknown, max = MAX_LEN): string | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  return String(v).replace(/\u0000/g, "").trim().slice(0, max) || null;
};

/** Nettoie une ligne. Une valeur invalide va dans les notes (jamais dans un mauvais champ). null = pas de nom d'entreprise. */
export function cleanProspect(raw: Partial<Record<keyof ImportProspect, unknown>>): ImportProspect | null {
  const companyName = text(raw.companyName, 200);
  if (!companyName) return null;
  const notes: string[] = [];
  const given = text(raw.notes, 5000);
  if (given) notes.push(given);

  const emailCell = text(raw.email);
  const emails = [...new Set([...(emailCell?.match(EMAIL_FIND_RE) ?? []), ...(text(raw.secondaryEmail)?.match(EMAIL_FIND_RE) ?? [])]
    .map((e) => e.replace(/^mailto:/i, "").replace(/\.+$/, "").toLowerCase()))].filter((e) => EMAIL_RE.test(e));
  if (emailCell && !emails.length) notes.push(`Courriel : ${emailCell}`);

  let phone = text(raw.phone, 60);
  if (phone && !isPhone(phone)) {
    notes.push(`Téléphone : ${phone}`);
    phone = null;
  }

  let googleMapsUrl = text(raw.googleMapsUrl, 2000);
  let website = text(raw.website, 2000);
  if (website && MAPS_RE.test(website)) {
    googleMapsUrl ??= website;
    website = null;
  }
  if (website && !WEBSITE_RE.test(website)) {
    notes.push(`Site web : ${website}`);
    website = null;
  }
  if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
  const link = (v: string | null) => (v && WEBSITE_RE.test(v) ? (/^https?:\/\//i.test(v) ? v : `https://${v}`) : null);

  const ownerName = text(raw.ownerName, 120);
  const reviews = text(raw.reviewCount)?.replace(/[()\s,\u00a0\u202f]/g, "") ?? "";
  return {
    companyName,
    ownerName,
    ownerFirstName: text(raw.ownerFirstName, 60) ?? (ownerName ? firstNameOf(ownerName) : null),
    ownerRole: text(raw.ownerRole, 120),
    email: emails[0] ?? null,
    secondaryEmail: emails[1] ?? null,
    phone: phone ? formatPhone(phone) : null,
    website,
    city: text(raw.city, 120),
    address: text(raw.address),
    industry: text(raw.industry, 200),
    reviewCount: /^\d{1,7}$/.test(reviews) ? Number(reviews) : null,
    googleMapsUrl: link(googleMapsUrl),
    linkedinUrl: link(text(raw.linkedinUrl, 2000)),
    notes: notes.join(" | ") || null,
  };
}

/** Applique le choix des colonnes à toutes les lignes. */
export function mapRows(columns: string[], rows: string[][], mapping: ColumnMapping): { prospects: ImportProspect[]; withoutName: number } {
  const prospects: ImportProspect[] = [];
  let withoutName = 0;
  for (const row of rows) {
    const v: Partial<Record<ImportField, string>> = {};
    const notes: string[] = [];
    mapping.forEach((field, i) => {
      const cell = (row[i] ?? "").trim();
      if (!field || !cell) return;
      if (field === "notes") notes.push(/^(notes?|commentaires?|comments?)$/.test(foldText(columns[i])) ? cell : `${columns[i]} : ${cell}`);
      else v[field] = cell;
    });
    const p = cleanProspect({
      ...v,
      ownerName: v.ownerName || [v.firstName, v.lastName].filter(Boolean).join(" "),
      ownerFirstName: v.firstName,
      notes: notes.join(" | "),
    });
    if (p) prospects.push(p);
    else withoutName++;
  }
  return { prospects, withoutName };
}

/** Lien Google Sheets → adresse d'export CSV de l'onglet ouvert (toujours docs.google.com). null = pas un lien Google Sheets. */
export function googleSheetCsvUrl(link: string): string | null {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.hostname !== "docs.google.com") return null;
  const gid = (u.hash + "&" + u.search).match(/gid=(\d+)/)?.[1];
  const published = u.pathname.match(/\/spreadsheets\/d\/e\/([\w-]+)/)?.[1];
  if (published) return `https://docs.google.com/spreadsheets/d/e/${published}/pub?output=csv${gid ? `&gid=${gid}&single=true` : ""}`;
  const id = u.pathname.match(/\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)/)?.[1];
  return id ? `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid ? `&gid=${gid}` : ""}` : null;
}
