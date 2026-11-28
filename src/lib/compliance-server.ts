import { prisma } from "@/lib/db";
import { missingPostalAddressFields, postalAddressError } from "@/lib/compliance";

/** Message d'erreur LCAP si l'adresse postale de l'entreprise est incomplète, sinon null. */
export async function postalAddressIssue(workspaceId: string | null | undefined): Promise<string | null> {
  if (!workspaceId) return postalAddressError(["adresse", "ville", "province", "code postal"]);
  const row = await prisma.appSettings.findUnique({ where: { workspaceId }, select: { data: true } });
  const company = ((row?.data as Record<string, unknown>)?.company || {}) as Record<string, string>;
  const missing = missingPostalAddressFields(company);
  return missing.length ? postalAddressError(missing) : null;
}
