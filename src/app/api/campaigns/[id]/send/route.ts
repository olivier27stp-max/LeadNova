import { NextRequest, NextResponse } from "next/server";
import { contactGreetingName } from "@/lib/owner-name";
import { prisma } from "@/lib/db";
import { sendEmail, canSendEmail, isUnverifiedGuess } from "@/lib/email-sender";
import { logActivity } from "@/lib/activity";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { postalAddressIssue } from "@/lib/compliance-server";
import { queueRemainingForTomorrow } from "@/lib/process-scheduled-emails";
import { pickCampaignMessage, formProviderLabel } from "@/lib/form-detection";

interface CompanySettings {
  name?: string;
  email?: string;
  phone?: string;
  website?: string;
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
}

function titleCase(str: string): string {
  return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

function interpolate(
  template: string,
  prospect: { companyName: string; city?: string | null; contactFormProvider?: string | null; ownerFirstName?: string | null; ownerConfidence?: string | null },
  company: CompanySettings
): string {
  return template
    .replace(/\{\{company_name\}\}/g, prospect.companyName)
    .replace(/\{\{form_provider\}\}/g, formProviderLabel(prospect))
    .replace(/\{\{city\}\}/g, titleCase(prospect.city || "votre région"))
    .replace(/\{\{contact_name\}\}/g, contactGreetingName(prospect))
    .replace(/\{\{company_email\}\}/g, company.email || "")
    .replace(/\{\{company_phone\}\}/g, company.phone || "")
    .replace(/\{\{company_website\}\}/g, company.website || "")
    .replace(/\{\{company_address\}\}/g, company.address || "")
    .replace(/\{\{company_city\}\}/g, company.city || "")
    .replace(/\{\{company_province\}\}/g, company.province || "")
    .replace(/\{\{company_postal_code\}\}/g, company.postalCode || "")
    .replace(/\{\{company_country\}\}/g, company.country || "")
    .replace(/\{\{sender_name\}\}/g, company.name || "");
}

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
  const ctx = await requireWorkspaceContext();
  const { id } = await params;

  // Fetch campaign — verify workspace ownership
  const campaign = await prisma.campaign.findFirst({
    where: { id, workspaceId: ctx.workspaceId },
    include: {
      contacts: {
        include: {
          prospect: {
            select: { id: true, companyName: true, email: true, city: true, contactFormStatus: true, contactFormProvider: true, ownerFirstName: true, ownerConfidence: true, emailGuessed: true, emailStatus: true },
          },
        },
      },
    },
  });

  if (!campaign) {
    return NextResponse.json({ error: "Campagne introuvable" }, { status: 404 });
  }
  // Prevent concurrent sends — atomically lock the campaign
  if (campaign.status === "ACTIVE" && campaign.lastSentAt) {
    const minutesSinceLastSend = (Date.now() - new Date(campaign.lastSentAt).getTime()) / 60000;
    if (minutesSinceLastSend < 2) {
      return NextResponse.json(
        { error: "Envoi déjà en cours. Veuillez patienter." },
        { status: 409 }
      );
    }
  }

  if (!campaign.emailSubject || !campaign.emailBody) {
    return NextResponse.json(
      { error: "Le message de la campagne n'est pas configuré. Renseignez le sujet et le corps de l'email." },
      { status: 400 }
    );
  }

  // Load company settings (source of truth for template variables)
  const settingsRecord = await prisma.appSettings.findUnique({
    where: { workspaceId: ctx.workspaceId },
  });
  const settingsData = settingsRecord?.data as Record<string, unknown> | null;
  const companySettings = (settingsData?.company || {}) as CompanySettings;

  // LCAP : pas d'envoi sans adresse postale complète
  const addressIssue = await postalAddressIssue(ctx.workspaceId);
  if (addressIssue) {
    return NextResponse.json({ error: addressIssue, code: "POSTAL_ADDRESS_MISSING" }, { status: 400 });
  }

  // Block sending if contact email is not configured
  if (!companySettings.email) {
    return NextResponse.json(
      { error: "Aucun email de contact configuré. Allez dans Paramètres → Entreprise pour renseigner votre email avant d'envoyer." },
      { status: 400 }
    );
  }

  const prospects = campaign.contacts.map((c) => c.prospect);
  const skippedNoEmail = prospects.filter((p) => !p.email).length;
  // Courriels devinés non vérifiés (emailStatus ≠ « valid ») : ignorés
  const skippedGuessed = prospects.filter((p) => p.email && isUnverifiedGuess(p)).length;
  const withEmail = prospects.filter((p) => p.email && !isUnverifiedGuess(p));

  // Skip prospects already emailed in this campaign or unsubscribed
  const alreadySentIds = new Set<string>();
  const unsubscribedIds = new Set<string>();
  for (const p of withEmail) {
    const existing = await prisma.emailActivity.findFirst({
      where: { prospectId: p.id, campaignId: id, isFollowUp: false },
      select: { id: true },
    });
    if (existing) alreadySentIds.add(p.id);
    const unsub = await prisma.emailActivity.findFirst({
      where: { prospectId: p.id, unsubscribed: true },
      select: { id: true },
    });
    if (unsub) unsubscribedIds.add(p.id);
  }
  const toSend = withEmail.filter((p) => !alreadySentIds.has(p.id) && !unsubscribedIds.has(p.id));
  const skippedAlreadySent = alreadySentIds.size;

  let sent = 0;
  let failed = 0;
  const errors: string[] = [];
  // Index du premier contact non envoyé faute de boîte disponible (null = tout a été tenté)
  let deferredFrom: number | null = null;

  for (const [i, prospect] of toSend.entries()) {
    const { allowed, reason } = await canSendEmail(ctx.workspaceId);
    if (!allowed) {
      errors.push(`Limite journalière atteinte: ${reason}`);
      deferredFrom = i;
      break;
    }

    const message = pickCampaignMessage(
      { emailSubject: campaign.emailSubject, emailBody: campaign.emailBody, emailSubjectNoForm: campaign.emailSubjectNoForm, emailBodyNoForm: campaign.emailBodyNoForm },
      prospect
    );
    const subject = interpolate(message.subject, prospect, companySettings);
    const body = interpolate(message.body, prospect, companySettings);

    const result = await sendEmail(prospect.id, subject, body, id);
    if (result.deferred) {
      errors.push(result.error || "Aucune boîte d'envoi disponible");
      deferredFrom = i;
      break;
    }

    if (result.success) {
      sent++;
    } else {
      failed++;
      errors.push(`${prospect.companyName}: ${result.error}`);
    }

    // Small delay between sends (2-5 seconds)
    if (toSend.indexOf(prospect) < toSend.length - 1) {
      await new Promise((r) => setTimeout(r, 2000 + Math.random() * 3000));
    }
  }

  // Contacts restants : mis en file pour le lendemain (envoi planifié), jamais perdus
  let deferred = 0;
  if (deferredFrom !== null) {
    const remainingIds = toSend.slice(deferredFrom).map((p) => p.id);
    deferred = remainingIds.length;
    await queueRemainingForTomorrow(ctx.workspaceId, id, remainingIds);
    errors.push(`${deferred} contact(s) reporté(s) au lendemain (envoi planifié)`);
  }

  // Update campaign: mark as ACTIVE and record last sent time (used for follow-up scheduling)
  if (sent > 0) {
    await prisma.campaign.update({
      where: { id },
      data: {
        lastSentAt: new Date(),
        status: "ACTIVE",
      },
    });

    // Clear old dismissed follow-ups for this campaign so new ones appear in calendar
    try {
      await prisma.dismissedFollowUp.deleteMany({
        where: {
          workspaceId: ctx.workspaceId,
          eventKey: { startsWith: `fu_${id}_` },
        },
      });
    } catch {
      // Not critical
    }
  }

  await logActivity({
    action: "campaign_sent",
    type: sent > 0 ? "success" : "error",
    title: `Campagne "${campaign.name}" envoyée`,
    details: `${sent} envoyé(s), ${failed} échoué(s), ${skippedNoEmail} sans email`
      + (skippedGuessed > 0 ? `, ${skippedGuessed} courriel(s) deviné(s) non vérifié(s) ignoré(s)` : ""),
    relatedEntityType: "campaign",
    relatedEntityId: id,
  });

  return NextResponse.json({ sent, failed, deferred, skippedNoEmail, skippedAlreadySent, skippedGuessed, errors });
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
