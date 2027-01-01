import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { generateBatchId } from "@/lib/activity";
import { websiteKey } from "@/lib/discovery";
import { calculateLeadScore } from "@/lib/lead-scoring";
import { cleanProspect, foldText, type ImportProspect } from "@/lib/sheet-import";

export interface CampaignImportResult {
  batchId: string;
  /** Nouveaux prospects créés (et ajoutés à la campagne) */
  created: number;
  /** Prospects déjà dans LeadNova, ajoutés à la campagne sans créer de doublon */
  existing: number;
  /** Lignes répétées dans le fichier (même entreprise) */
  repeated: number;
  /** Prospects archivés dans LeadNova : laissés de côté */
  archived: number;
  /** Mots-clés bloqués (Paramètres → Ciblage) */
  blocked: number;
  /** Lignes sans nom d'entreprise */
  invalid: number;
}

const SELECT = {
  id: true, companyName: true, city: true, email: true, emailGuessed: true, secondaryEmail: true, phone: true, website: true,
  address: true, industry: true, reviewCount: true, googleMapsUrl: true, linkedinUrl: true, ownerName: true, notes: true,
  competitorCrm: true, status: true, archivedAt: true,
} as const;

interface Known {
  id: string;
  companyName: string;
  city: string | null;
  email: string | null;
  emailGuessed?: boolean;
  phone: string | null;
  website: string | null;
  archivedAt?: Date | null;
}

const phoneKey = (p?: string | null) => {
  const d = (p ?? "").replace(/(ext|poste|x|#).*$/i, "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};

/** Index des prospects connus : courriel, puis nom + ville, puis site web ou téléphone. */
class Index<T extends Known> {
  private email = new Map<string, T>();
  private name = new Map<string, T[]>();
  private site = new Map<string, T[]>();
  private phone = new Map<string, T[]>();

  add(p: T) {
    const push = (m: Map<string, T[]>, k: string | null) => { if (k) m.set(k, [...(m.get(k) ?? []), p]); };
    if (p.email && !this.email.has(p.email.toLowerCase())) this.email.set(p.email.toLowerCase(), p);
    push(this.name, foldText(p.companyName));
    push(this.site, websiteKey(p.website));
    push(this.phone, phoneKey(p.phone));
  }

  find(p: ImportProspect): T | undefined {
    const byEmail = p.email && this.email.get(p.email);
    if (byEmail) return byEmail;
    const city = foldText(p.city ?? "");
    const sameName = this.name.get(foldText(p.companyName)) ?? [];
    const byName = sameName.find((k) => foldText(k.city ?? "") === city) ?? sameName.find((k) => !city || !k.city);
    if (byName) return byName;
    // Même site ou même téléphone : même entreprise, sauf si chacune a son propre courriel (succursales, franchises)
    const near = [...(this.site.get(websiteKey(p.website) ?? "") ?? []), ...(this.phone.get(phoneKey(p.phone) ?? "") ?? [])];
    return near.find((k) => !p.email || !k.email || k.emailGuessed);
  }
}

async function blockedKeywords(workspaceId: string): Promise<string[]> {
  const row = await prisma.appSettings.findFirst({ where: { workspaceId }, select: { data: true } });
  const list = (row?.data as { targeting?: { blockedKeywords?: unknown } } | null)?.targeting?.blockedKeywords;
  return Array.isArray(list) ? list.map((k) => String(k).toLowerCase().trim()).filter(Boolean) : [];
}

/**
 * Importe une liste dans une campagne. Relançable sans risque : les prospects déjà créés sont reconnus.
 * Un prospect existant garde ses données ; seuls ses champs vides (ou un courriel deviné) sont complétés.
 */
export async function importIntoCampaign(workspaceId: string, campaignId: string, input: unknown[]): Promise<CampaignImportResult> {
  const batchId = generateBatchId();
  const res: CampaignImportResult = { batchId, created: 0, existing: 0, repeated: 0, archived: 0, blocked: 0, invalid: 0 };
  const keywords = await blockedKeywords(workspaceId);
  const known = await prisma.prospect.findMany({ where: { workspaceId }, select: SELECT });
  const index = new Index<(typeof known)[number]>();
  // Les actifs d'abord : un prospect archivé ne cache jamais une fiche active
  for (const p of known) if (!p.archivedAt) index.add(p);
  for (const p of known) if (p.archivedAt) index.add(p);

  const fresh = new Index<Known>();
  const toCreate: (ImportProspect & { id: string })[] = [];
  const toLink = new Map<string, { p: (typeof known)[number]; row: ImportProspect }>();

  for (const item of input) {
    const row = item && typeof item === "object" ? cleanProspect(item) : null;
    if (!row) { res.invalid++; continue; }
    const haystack = [row.companyName, row.industry, row.website, row.address].filter(Boolean).join(" ").toLowerCase();
    if (keywords.some((k) => haystack.includes(k))) { res.blocked++; continue; }
    const match = index.find(row);
    if (match) {
      if (match.archivedAt) res.archived++;
      else if (toLink.has(match.id)) res.repeated++;
      else toLink.set(match.id, { p: match, row });
      continue;
    }
    if (fresh.find(row)) { res.repeated++; continue; }
    const created = { ...row, id: randomUUID() };
    fresh.add(created);
    toCreate.push(created);
  }

  const now = new Date();
  // Contact fourni par le fichier : fiable, et la recherche IA du propriétaire ne le remplace pas
  const owner = (r: ImportProspect) => (r.ownerName
    ? { ownerName: r.ownerName, ownerFirstName: r.ownerFirstName, ownerRole: r.ownerRole, ownerConfidence: "high", ownerCheckedAt: now }
    : {});

  for (let i = 0; i < toCreate.length; i += 500) {
    await prisma.prospect.createMany({
      data: toCreate.slice(i, i + 500).map((r) => ({
        id: r.id,
        workspaceId,
        companyName: r.companyName,
        industry: r.industry,
        city: r.city,
        address: r.address,
        phone: r.phone,
        website: r.website,
        email: r.email,
        secondaryEmail: r.secondaryEmail,
        googleMapsUrl: r.googleMapsUrl,
        linkedinUrl: r.linkedinUrl,
        reviewCount: r.reviewCount,
        notes: r.notes,
        ...owner(r),
        source: "import",
        contactType: "prospect",
        status: r.email ? ("ENRICHED" as const) : ("NEW" as const),
        leadScore: calculateLeadScore(r),
        importBatchId: batchId,
      })),
      skipDuplicates: true,
    });
  }
  // Seulement les fiches vraiment écrites (une autre importation simultanée a pu en créer une identique)
  const written = toCreate.length
    ? await prisma.prospect.findMany({ where: { workspaceId, importBatchId: batchId }, select: { id: true } })
    : [];
  res.created = written.length;
  res.repeated += toCreate.length - written.length;

  for (const { p, row } of toLink.values()) {
    const data: Record<string, unknown> = {};
    for (const f of ["phone", "website", "city", "address", "industry", "reviewCount", "googleMapsUrl", "linkedinUrl", "notes"] as const) {
      if ((p[f] === null || p[f] === "") && row[f] !== null) data[f] = row[f];
    }
    if (row.email && (!p.email || (p.emailGuessed && p.email.toLowerCase() !== row.email))) {
      Object.assign(data, { email: row.email, emailGuessed: false, emailStatus: "unknown", emailVerifiedAt: null });
      if (p.status === "NEW") data.status = "ENRICHED";
    } else if (row.email && p.emailGuessed) {
      data.emailGuessed = false; // le fichier confirme le courriel deviné
    }
    if (!p.ownerName) Object.assign(data, owner(row));
    if (!Object.keys(data).length) continue;
    data.leadScore = calculateLeadScore({ ...p, ...data });
    try {
      await prisma.prospect.update({ where: { id: p.id }, data });
    } catch (error) {
      // Ville complétée qui créerait un doublon (même nom + ville) : on garde la fiche telle quelle
      if ((error as { code?: string })?.code !== "P2002") throw error;
    }
  }
  res.existing = toLink.size;

  const ids = [...written.map((w) => w.id), ...toLink.keys()];
  for (let i = 0; i < ids.length; i += 1000) {
    await prisma.campaignContact.createMany({
      data: ids.slice(i, i + 1000).map((prospectId) => ({ campaignId, prospectId })),
      skipDuplicates: true,
    });
  }
  return res;
}
