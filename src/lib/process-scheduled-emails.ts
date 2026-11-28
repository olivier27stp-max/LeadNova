import { prisma } from "./db";
import { contactGreetingName } from "@/lib/owner-name";
import { sendEmail, canSendEmail, isUnverifiedGuess, NO_SENDER_AVAILABLE } from "./email-sender";
import { logActivity } from "./activity";
import { pickCampaignMessage, formProviderLabel } from "./form-detection";
import { isQuebecWeekend } from "./quebec-time";
import { missingPostalAddressFields, postalAddressError } from "./compliance";

/** Limite journalière atteinte : on reporte au lendemain, même heure (au lieu de marquer SENT/FAILED). */
function nextDaySameTime(scheduledFor: Date): Date {
  const next = new Date(scheduledFor);
  const now = Date.now();
  while (next.getTime() <= now) next.setTime(next.getTime() + 24 * 60 * 60 * 1000);
  return next;
}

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

/** If date falls on Saturday or Sunday, push to the next Monday */
function skipWeekend(date: Date): Date {
  const day = date.getDay();
  if (day === 6) date.setDate(date.getDate() + 2); // Saturday → Monday
  else if (day === 0) date.setDate(date.getDate() + 1); // Sunday → Monday
  return date;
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

/**
 * Envoi manuel interrompu faute de boîte d'envoi : les contacts restants partent le lendemain
 * (envoi planifié), jamais perdus. S'ajoute à un envoi planifié déjà en attente pour la campagne.
 */
export async function queueRemainingForTomorrow(workspaceId: string, campaignId: string, prospectIds: string[]): Promise<void> {
  if (prospectIds.length === 0) return;
  const pending = await prisma.scheduledEmail.findFirst({
    where: { workspaceId, campaignId, status: "PENDING" },
    select: { id: true, snapshotProspectIds: true },
  });
  if (pending) {
    // Liste vide = tous les contacts de la campagne : déjà couverts
    if ((pending.snapshotProspectIds || []).length > 0) {
      const merged = Array.from(new Set([...(pending.snapshotProspectIds || []), ...prospectIds]));
      await prisma.scheduledEmail.update({ where: { id: pending.id }, data: { snapshotProspectIds: merged } });
    }
    return;
  }
  await prisma.scheduledEmail.create({
    data: {
      workspaceId,
      campaignId,
      scheduledFor: new Date(Date.now() + 24 * 60 * 60 * 1000),
      timezone: "America/Toronto",
      status: "PENDING",
      snapshotProspectIds: prospectIds,
      error: NO_SENDER_AVAILABLE,
    },
  });
}

export async function processScheduledEmails(): Promise<{ processed: number; errors: string[] }> {
  // Recovery: reset emails stuck in PROCESSING for more than 10 minutes (crashed previous run)
  const stuckCutoff = new Date(Date.now() - 10 * 60 * 1000);
  const recovered = await prisma.scheduledEmail.updateMany({
    where: {
      status: "PROCESSING",
      updatedAt: { lte: stuckCutoff },
    },
    data: { status: "PENDING" },
  });
  if (recovered.count > 0) {
    console.log(`[cron] Recovered ${recovered.count} stuck PROCESSING email(s)`);
  }

  const due = await prisma.scheduledEmail.findMany({
    where: {
      status: "PENDING",
      scheduledFor: { lte: new Date() },
    },
    orderBy: { scheduledFor: "asc" },
    take: 10,
  });

  if (due.length > 0) {
    console.log(`[cron] Found ${due.length} scheduled email(s) to process`);
  }

  let processed = 0;
  const errors: string[] = [];

  for (const scheduled of due) {
    // Mark as PROCESSING (optimistic lock — prevents duplicate sends)
    const locked = await prisma.scheduledEmail.updateMany({
      where: { id: scheduled.id, status: "PENDING" },
      data: { status: "PROCESSING" },
    });
    if (locked.count === 0) continue; // already picked up by another worker

    try {
      if (scheduled.campaignId) {
        // Campaign send
        const campaign = await prisma.campaign.findUnique({
          where: { id: scheduled.campaignId },
          select: {
            id: true,
            name: true,
            workspaceId: true,
            emailSubject: true,
            emailBody: true,
            emailSubjectNoForm: true,
            emailBodyNoForm: true,
          },
        });

        if (!campaign || !campaign.emailSubject || !campaign.emailBody) {
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: { status: "FAILED", error: "Campagne ou message introuvable" },
          });
          errors.push(`${scheduled.id}: Campagne introuvable`);
          continue;
        }

        // Load company settings for template variable interpolation
        const settingsRecord = campaign.workspaceId
          ? await prisma.appSettings.findUnique({ where: { workspaceId: campaign.workspaceId } })
          : await prisma.appSettings.findFirst();
        const settingsData = settingsRecord?.data as Record<string, unknown> | null;
        const companySettings = (settingsData?.company || {}) as CompanySettings;

        // LCAP : pas d'envoi sans adresse postale complète
        const missingAddress = missingPostalAddressFields(companySettings);
        if (missingAddress.length > 0) {
          const error = postalAddressError(missingAddress);
          await prisma.scheduledEmail.update({ where: { id: scheduled.id }, data: { status: "FAILED", error } });
          await logActivity({ action: "campaign_sent", type: "error", title: `Campagne "${campaign.name}" non envoyée`, details: error, workspaceId: campaign.workspaceId ?? undefined, relatedEntityType: "campaign", relatedEntityId: campaign.id });
          errors.push(`${scheduled.id}: ${error}`);
          continue;
        }

        // Use snapshot prospect IDs (saved at schedule time) — fall back to live campaign contacts
        let prospectIds: string[] = scheduled.snapshotProspectIds || [];
        if (prospectIds.length === 0) {
          const contacts = await prisma.campaignContact.findMany({
            where: { campaignId: scheduled.campaignId },
            select: { prospectId: true },
          });
          prospectIds = contacts.map((c) => c.prospectId);
        }

        if (prospectIds.length === 0) {
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: { status: "FAILED", error: "Aucun contact dans la campagne" },
          });
          errors.push(`${scheduled.id}: Aucun contact`);
          continue;
        }

        // Load prospects from snapshot IDs
        const allProspects = await prisma.prospect.findMany({
          where: { id: { in: prospectIds } },
          select: { id: true, companyName: true, email: true, city: true, contactFormStatus: true, contactFormProvider: true, ownerFirstName: true, ownerConfidence: true, emailGuessed: true, emailStatus: true },
        });
        // Courriels devinés non vérifiés : ignorés
        const skippedGuessed = allProspects.filter((p) => p.email && isUnverifiedGuess(p)).length;
        const withEmail = allProspects.filter((p) => p.email && !isUnverifiedGuess(p));

        // Skip prospects already emailed in this campaign (prevents duplicates across batches)
        const alreadySentIds = new Set<string>();
        for (const p of withEmail) {
          const existing = await prisma.emailActivity.findFirst({
            where: { prospectId: p.id, campaignId: campaign.id },
            select: { id: true },
          });
          if (existing) alreadySentIds.add(p.id);
        }
        const prospects = withEmail.filter((p) => !alreadySentIds.has(p.id));

        let sent = 0;
        let failed = 0;
        let stoppedByLimit = false;

        for (const prospect of prospects) {
          const { allowed } = await canSendEmail(campaign.workspaceId);
          if (!allowed) {
            stoppedByLimit = true;
            break;
          }

          // Re-vérifie juste avant l'envoi : une autre exécution a pu l'envoyer entre-temps
          const alreadySent = await prisma.emailActivity.findFirst({
            where: { prospectId: prospect.id, campaignId: campaign.id },
            select: { id: true },
          });
          if (alreadySent) continue;

          const message = pickCampaignMessage(
            { emailSubject: campaign.emailSubject, emailBody: campaign.emailBody, emailSubjectNoForm: campaign.emailSubjectNoForm, emailBodyNoForm: campaign.emailBodyNoForm },
            prospect
          );
          const subject = interpolate(message.subject, prospect, companySettings);
          const body = interpolate(message.body, prospect, companySettings);
          const result = await sendEmail(prospect.id, subject, body, campaign.id);
          if (result.deferred) {
            stoppedByLimit = true; // plus de boîte d'envoi disponible : suite demain
            break;
          }
          if (result.success) sent++;
          else failed++;

          // Battement de cœur : garde updatedAt récent pour que la reprise « PROCESSING > 10 min »
          // ne relance pas cette ligne pendant un long envoi (300 contacts ≈ 20 min)
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: { updatedAt: new Date() },
          });

          if (prospects.indexOf(prospect) < prospects.length - 1) {
            await new Promise((r) => setTimeout(r, 2000 + Math.random() * 3000));
          }
        }

        const totalSent = (scheduled.sentCount || 0) + sent;
        const totalFailed = (scheduled.failedCount || 0) + failed;
        if (stoppedByLimit) {
          // Limite journalière atteinte : les contacts restants partiront demain
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: {
              status: "PENDING",
              scheduledFor: nextDaySameTime(scheduled.scheduledFor),
              sentCount: totalSent,
              failedCount: totalFailed,
              error: "Limite journalière atteinte — suite reportée au lendemain",
            },
          });
        } else {
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: { status: "SENT", sentAt: new Date(), sentCount: totalSent, failedCount: totalFailed, error: null },
          });
        }

        // Update campaign lastSentAt so follow-ups can be scheduled correctly
        if (sent > 0) {
          await prisma.campaign.update({
            where: { id: campaign.id },
            data: { lastSentAt: new Date(), status: "ACTIVE" },
          });
        }

        await logActivity({
          action: "campaign_sent",
          type: sent > 0 ? "success" : "error",
          title: `Campagne "${campaign.name}" envoyée (planifié)`,
          details: `${sent} envoyé(s), ${failed} échoué(s)`
            + (skippedGuessed > 0 ? `, ${skippedGuessed} courriel(s) deviné(s) non vérifié(s) ignoré(s)` : "")
            + (stoppedByLimit ? " — limite journalière atteinte, suite demain" : ""),
          relatedEntityType: "campaign",
          relatedEntityId: campaign.id,
        });

      } else if (scheduled.prospectId && scheduled.subject && scheduled.body) {
        // Individual prospect send
        const { allowed } = await canSendEmail(scheduled.workspaceId);
        if (!allowed) {
          // Limite journalière atteinte : reporté au lendemain plutôt qu'abandonné
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: {
              status: "PENDING",
              scheduledFor: nextDaySameTime(scheduled.scheduledFor),
              error: "Limite journalière atteinte — reporté au lendemain",
            },
          });
          continue;
        }

        const result = await sendEmail(scheduled.prospectId, scheduled.subject, scheduled.body);
        if (result.deferred) {
          await prisma.scheduledEmail.update({
            where: { id: scheduled.id },
            data: { status: "PENDING", scheduledFor: nextDaySameTime(scheduled.scheduledFor), error: result.error },
          });
          continue;
        }
        await prisma.scheduledEmail.update({
          where: { id: scheduled.id },
          data: {
            status: result.success ? "SENT" : "FAILED",
            sentAt: result.success ? new Date() : null,
            error: result.error || null,
          },
        });
      }

      processed++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erreur inconnue";
      await prisma.scheduledEmail.update({
        where: { id: scheduled.id },
        data: { status: "FAILED", error: msg },
      });
      errors.push(`${scheduled.id}: ${msg}`);
    }
  }

  return { processed, errors };
}

/**
 * Auto follow-up: scans all ACTIVE campaigns that have a follow-up template,
 * finds contacts eligible for follow-up, and sends them automatically.
 * Runs from the cron scheduler.
 */
export async function processAutoFollowUps(): Promise<{ sent: number; errors: string[] }> {
  let totalSent = 0;
  const allErrors: string[] = [];

  // Find all active campaigns with follow-up templates (legacy or new array)
  const campaigns = await prisma.campaign.findMany({
    where: {
      status: "ACTIVE",
    },
    select: {
      id: true,
      name: true,
      workspaceId: true,
      followUpSubject: true,
      followUpBody: true,
      followUps: true,
    },
  });

  for (const campaign of campaigns) {
    // Build ordered follow-up templates: prefer new followUps array, fall back to legacy fields
    interface FollowUpTemplate { subject: string; body: string; }
    const followUpTemplates: FollowUpTemplate[] = [];
    const rawFollowUps = campaign.followUps as unknown;
    if (Array.isArray(rawFollowUps) && rawFollowUps.length > 0) {
      for (const fu of rawFollowUps) {
        const f = fu as { subject?: string; body?: string };
        if (f.subject || f.body) followUpTemplates.push({ subject: f.subject || "", body: f.body || "" });
      }
    }
    // Fall back to legacy single follow-up fields
    if (followUpTemplates.length === 0 && campaign.followUpSubject && campaign.followUpBody) {
      followUpTemplates.push({ subject: campaign.followUpSubject, body: campaign.followUpBody });
    }
    if (followUpTemplates.length === 0) continue; // No follow-up configured

    // Load workspace automation + company settings
    const settingsRow = campaign.workspaceId
      ? await prisma.appSettings.findUnique({ where: { workspaceId: campaign.workspaceId } })
      : await prisma.appSettings.findFirst();
    const settings = (settingsRow?.data as Record<string, unknown>) || {};
    const automation = (settings.automation as Record<string, unknown>) || {};
    const companySettings = ((settings.company || {}) as CompanySettings);

    const autoFollowUp = automation.autoFollowUp === true;
    if (!autoFollowUp) continue; // Auto follow-up disabled for this workspace

    const followUpDelayDays = (automation.followUpDelayDays as number) || 3;
    const maxFollowUps = Math.min((automation.maxFollowUps as number) || 3, followUpTemplates.length);
    const followUpDelays = Array.isArray(automation.followUpDelays) ? (automation.followUpDelays as number[]) : [];
    const followUpIntervalDays = (automation.followUpIntervalDays as number) || 5;
    const stopOnReply = automation.stopOnReply !== false;
    const shouldSkipWeekends = automation.skipWeekends !== false;

    // LCAP : pas de relance sans adresse postale complète
    const missingAddress = missingPostalAddressFields(companySettings);
    if (missingAddress.length > 0) {
      allErrors.push(`${campaign.name}: ${postalAddressError(missingAddress)}`);
      continue;
    }

    // If skipWeekends is enabled and today is a weekend, skip this campaign entirely
    if (shouldSkipWeekends && isQuebecWeekend()) continue;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - followUpDelayDays);

    // Get campaign contacts
    const campaignContacts = await prisma.campaignContact.findMany({
      where: { campaignId: campaign.id },
      include: {
        prospect: {
          select: { id: true, companyName: true, email: true, city: true, status: true, contactFormProvider: true, ownerFirstName: true, ownerConfidence: true, emailGuessed: true, emailStatus: true, lastReplySentiment: true },
        },
      },
    });

    let sent = 0;
    let failed = 0;
    let skippedGuessed = 0;

    for (const cc of campaignContacts) {
      const prospect = cc.prospect;
      if (!prospect.email) continue;
      if (prospect.status === "BOUNCED") continue;
      // Réponse positive (passe au pipeline) ou désabonnement : plus de relance, même si « arrêter si réponse » est décoché
      if (prospect.lastReplySentiment === "positive" || prospect.lastReplySentiment === "unsubscribe") continue;
      if (isUnverifiedGuess(prospect)) {
        skippedGuessed++;
        continue;
      }

      const { allowed } = await canSendEmail(campaign.workspaceId);
      if (!allowed) {
        allErrors.push(`${campaign.name}: Limite journalière atteinte`);
        break;
      }

      const emails = await prisma.emailActivity.findMany({
        where: { prospectId: prospect.id, campaignId: campaign.id, bounce: false },
        orderBy: { sentAt: "desc" },
        select: { sentAt: true, replyReceived: true, unsubscribed: true },
      });

      if (emails.length === 0) continue; // No initial email sent yet
      if (stopOnReply && emails.some((e) => e.replyReceived)) continue;
      if (emails.some((e) => e.unsubscribed)) continue; // Respect unsubscribe

      // Determine which follow-up number this would be
      // emails.length = 1 → need follow-up #1 (index 0), emails.length = 2 → follow-up #2 (index 1), etc.
      const followUpIndex = emails.length - 1;
      if (followUpIndex >= maxFollowUps) continue; // Already sent all follow-ups
      if (followUpIndex >= followUpTemplates.length) continue; // No template for this follow-up

      // First email must be older than followUpDelayDays (initial delay before any follow-up starts)
      const firstEmail = emails[emails.length - 1]; // oldest (ordered desc)
      if (firstEmail.sentAt > cutoffDate) continue;

      // Per-follow-up delay: use followUpDelays[followUpIndex] if available, else fallback to followUpIntervalDays
      const delayForThisFollowUp = followUpDelays[followUpIndex] || followUpIntervalDays;
      const intervalCutoff = new Date();
      intervalCutoff.setDate(intervalCutoff.getDate() - delayForThisFollowUp);
      // Last email must be older than the interval for this follow-up
      if (emails[0].sentAt > intervalCutoff) continue;

      const template = followUpTemplates[followUpIndex];
      const subject = interpolate(template.subject, prospect, companySettings);
      const body = interpolate(template.body, prospect, companySettings);
      const result = await sendEmail(prospect.id, subject, body, campaign.id, { followUpIndex: followUpIndex + 1 });
      if (result.deferred) break; // plus de boîte d'envoi disponible : les relances reprennent au prochain passage

      if (result.success) {
        sent++;
      } else {
        failed++;
        allErrors.push(`${campaign.name} → ${prospect.companyName}: ${result.error}`);
      }

      // Delay between sends
      await new Promise((r) => setTimeout(r, 2000 + Math.random() * 3000));
    }

    if (sent > 0 || failed > 0) {
      await logActivity({
        action: "followup_sent",
        type: sent > 0 ? "success" : "error",
        title: `Relances auto — ${campaign.name}`,
        details: `${sent} envoyé(s), ${failed} échoué(s)`
          + (skippedGuessed > 0 ? `, ${skippedGuessed} courriel(s) deviné(s) non vérifié(s) ignoré(s)` : ""),
        relatedEntityType: "campaign",
        relatedEntityId: campaign.id,
      });
    }

    totalSent += sent;
  }

  return { sent: totalSent, errors: allErrors };
}
