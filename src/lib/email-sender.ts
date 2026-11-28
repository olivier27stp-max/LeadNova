import nodemailer from "nodemailer";
import { buildClickUrl } from "@/lib/tracking";
import { prisma } from "./db";
import { DAILY_EMAIL_LIMIT, EMAIL_DELAY_MIN_SECONDS, EMAIL_DELAY_MAX_SECONDS } from "./config";
import { wrapInEmailTemplate, getTextFooter, getLogoAttachment, type CompanyInfo } from "./email-template";
import { decrypt } from "./crypto";
import { startOfQuebecDay } from "./quebec-time";
import { generateMessageId } from "./inbound-mail";
import { missingPostalAddressFields, postalAddressError } from "./compliance";
import { hasSendingCapacity, getNextSendingAccount, recordTestSend } from "./email-account-rotation";

// ─── Types ───────────────────────────────────────────────

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
}

interface SenderInfo {
  from: string;
  replyTo?: string;
  logoUrl?: string;
  logoEnabled: boolean;
  provider: "resend" | "smtp" | "gmail_oauth";
  smtp: SmtpConfig;
  companyInfo: CompanyInfo;
  workspaceId?: string | null;
  trackingDomain?: string;
}

// ─── Config builders ─────────────────────────────────────

function buildSmtpConfig(emailSettings: Record<string, string> | null): SmtpConfig {
  const host = emailSettings?.smtpHost || process.env.SMTP_HOST || "";
  const port = parseInt(emailSettings?.smtpPort || process.env.SMTP_PORT || "587", 10);
  return {
    host,
    port,
    secure: port === 465,
    auth: {
      user: emailSettings?.smtpUser || process.env.SMTP_USER || "",
      pass: decrypt(emailSettings?.smtpPass || "") || process.env.SMTP_PASS || "",
    },
  };
}

async function getSenderInfo(workspaceId?: string | null): Promise<SenderInfo> {
  const fallbackSmtp = buildSmtpConfig(null);
  const fallbackProvider = process.env.RESEND_API_KEY ? "resend" : "smtp";

  try {
    const record = workspaceId
      ? await prisma.appSettings.findUnique({ where: { workspaceId } })
      : await prisma.appSettings.findFirst();
    const data = record?.data as Record<string, unknown> | null;
    const emailSettings = data?.email as Record<string, string> | null;
    const companySettings = data?.company as Record<string, string> | null;

    const smtp = buildSmtpConfig(emailSettings);

    // Contact email from Settings → Company → Contact Email (source of truth)
    const contactEmail = companySettings?.email || "";

    // FROM email: contactEmail > senderEmail override > SMTP user > env fallback
    const fromEmail = contactEmail
      || emailSettings?.senderEmail
      || smtp.auth.user
      || process.env.SMTP_FROM
      || process.env.SMTP_USER
      || "";

    // FROM name: company name > env fallback
    const fromName = companySettings?.name || process.env.COMPANY_NAME || "";
    const from = fromName ? `"${fromName}" <${fromEmail}>` : fromEmail;

    // Reply-To = always the Contact Email from Settings (not SMTP user or fallbacks)
    const replyTo = contactEmail || fromEmail || undefined;

    const logoUrl = emailSettings?.logoUrl || undefined;
    const logoEnabled = emailSettings?.logoEnabled !== undefined
      ? String(emailSettings.logoEnabled) !== "false"
      : true;

    // Provider detection — "gmail" and "outlook" are SMTP with pre-configured hosts
    const rawProvider = emailSettings?.provider || "";
    let smtpHost = emailSettings?.smtpHost || process.env.SMTP_HOST || "";
    if (rawProvider === "gmail") {
      smtpHost = "smtp.gmail.com";
      smtp.host = "smtp.gmail.com";
      smtp.port = 587;
      smtp.secure = false;
    } else if (rawProvider === "outlook") {
      smtpHost = "smtp.office365.com";
      smtp.host = "smtp.office365.com";
      smtp.port = 587;
      smtp.secure = false;
    }

    let provider: "resend" | "smtp" | "gmail_oauth";
    if (rawProvider === "gmail_oauth") {
      provider = "gmail_oauth";
    } else if (rawProvider === "gmail" || rawProvider === "outlook") {
      provider = "smtp";
    } else if (emailSettings?.provider === "resend") {
      provider = "resend";
    } else if (emailSettings?.provider === "smtp" && smtpHost && !smtpHost.includes("localhost") && !smtpHost.includes("127.0.0.1")) {
      provider = "smtp";
    } else if (process.env.RESEND_API_KEY) {
      provider = "resend";
    } else if (smtpHost) {
      provider = "smtp";
    } else {
      provider = fallbackProvider;
    }

    // Build company info from DB settings — source of truth for templates
    const companyInfo: CompanyInfo = {
      name: companySettings?.name || undefined,
      email: companySettings?.email || undefined,
      phone: companySettings?.phone || undefined,
      website: companySettings?.website || undefined,
      address: companySettings?.address || undefined,
      city: companySettings?.city || undefined,
      province: companySettings?.province || undefined,
      postalCode: companySettings?.postalCode || undefined,
      country: companySettings?.country || undefined,
      emailSignature: companySettings?.emailSignature || undefined,
    };

    // Custom tracking domain (e.g. track.clientdomain.com)
    const trackingDomain = emailSettings?.trackingDomain || undefined;

    return { from, replyTo, logoUrl, logoEnabled, provider, smtp, companyInfo, workspaceId, trackingDomain };
  } catch {
    const fallbackFrom = process.env.SMTP_FROM || process.env.SMTP_USER || "";
    return { from: fallbackFrom, provider: fallbackProvider, smtp: fallbackSmtp, logoEnabled: true, companyInfo: {}, workspaceId };
  }
}

// ─── Send implementations ────────────────────────────────

async function sendViaSmtp(
  to: string,
  subject: string,
  html: string,
  text: string,
  senderInfo: SenderInfo,
  unsubscribeUrl?: string,
  messageId?: string
): Promise<void> {
  const transporter = nodemailer.createTransport(senderInfo.smtp);

  // SMTP: use CID inline attachment (file embedded in email — works offline, no public URL needed).
  // Nodemailer natively supports CID, and the template already uses src="cid:company-logo".
  const finalHtml = html;
  let attachments: object[] = [];

  if (senderInfo.logoEnabled && senderInfo.logoUrl) {
    const logoAttachment = getLogoAttachment(senderInfo.logoUrl);
    if (logoAttachment) {
      // Keep src="cid:company-logo" as-is — nodemailer resolves it via the attachment CID
      attachments = [logoAttachment];
    }
  }

  await transporter.sendMail({
    from: senderInfo.from,
    ...(senderInfo.replyTo ? { replyTo: senderInfo.replyTo } : {}),
    ...(messageId ? { messageId } : {}),
    to,
    subject,
    text,
    html: finalHtml,
    attachments,
    ...(unsubscribeUrl ? {
      headers: {
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    } : {}),
  });
}

// ─── Helpers ─────────────────────────────────────────────

async function getTodaySentCount(): Promise<number> {
  // Journée = heure du Québec (le serveur tourne en UTC).
  // Les échecs d'envoi ne laissent plus de ligne ; un vrai rebond a bien été envoyé et compte.
  return prisma.emailActivity.count({
    where: {
      sentAt: { gte: startOfQuebecDay() },
    },
  });
}

/** Courriel deviné (pattern) et pas vérifié « valid » : on ne l'envoie pas en campagne. */
export function isUnverifiedGuess(p: { emailGuessed?: boolean | null; emailStatus?: string | null }): boolean {
  return p.emailGuessed === true && p.emailStatus !== "valid";
}

/** Rejet définitif du destinataire par le serveur SMTP (5xx à RCPT TO) = vrai rebond. */
function isHardRecipientRejection(error: unknown): boolean {
  const e = error as { code?: string; responseCode?: number; command?: string } | null;
  if (!e) return false;
  if (e.code === "EENVELOPE") return true;
  return typeof e.responseCode === "number" && e.responseCode >= 550 && e.responseCode <= 553 && /RCPT/i.test(e.command || "");
}

async function isBlacklisted(email: string, workspaceId?: string | null): Promise<boolean> {
  const domain = email.split("@")[1];

  const match = await prisma.blacklist.findFirst({
    where: {
      OR: [{ email }, { domain }],
      ...(workspaceId ? { workspaceId } : {}),
    },
  });

  return !!match;
}

export const NO_SENDER_AVAILABLE = "Aucune boîte d'envoi disponible aujourd'hui (limites atteintes ou aucune boîte active) — reporté au lendemain";

/**
 * Peut-on envoyer maintenant ? Limite globale + (avec workspaceId) au moins une boîte d'envoi
 * avec de la capacité. La prospection ne part JAMAIS du SMTP principal (Paramètres → Courriel).
 */
export async function canSendEmail(workspaceId?: string | null): Promise<{
  allowed: boolean;
  reason?: string;
  sentToday: number;
}> {
  const sentToday = await getTodaySentCount();

  if (sentToday >= DAILY_EMAIL_LIMIT) {
    return {
      allowed: false,
      reason: `Daily limit reached (${sentToday}/${DAILY_EMAIL_LIMIT})`,
      sentToday,
    };
  }

  if (workspaceId && !(await hasSendingCapacity(workspaceId))) {
    return { allowed: false, reason: NO_SENDER_AVAILABLE, sentToday };
  }

  return { allowed: true, sentToday };
}

// ─── Main send function ──────────────────────────────────

export async function sendEmail(
  prospectId: string,
  subject: string,
  body: string,
  campaignId?: string,
  options?: { followUpIndex?: number }
): Promise<{ success: boolean; error?: string; deferred?: boolean }> {
  const prospect = await prisma.prospect.findUnique({
    where: { id: prospectId },
  });

  if (!prospect?.email) {
    return { success: false, error: "Prospect has no email address" };
  }

  if (await isBlacklisted(prospect.email, prospect.workspaceId)) {
    return { success: false, error: "Email is blacklisted" };
  }

  // Block sending to invalid or disposable emails (verified by email-verifier)
  const blockedStatuses = ["invalid", "disposable"];
  if (prospect.emailStatus && blockedStatuses.includes(prospect.emailStatus)) {
    return { success: false, error: `Email bloqué — statut: ${prospect.emailStatus}` };
  }

  // Block sending to prospects that have previously bounced
  const previousBounce = await prisma.emailActivity.findFirst({
    where: { prospectId, bounce: true },
    select: { id: true },
  });
  if (previousBounce) {
    return { success: false, error: "Email bloqué — bounce précédent détecté" };
  }

  // ── Multi-sender rotation ──
  // If workspace has EmailAccounts, use rotation instead of single-sender
  let multiSenderAccount: { id: string; email: string; displayName: string | null; smtpHost: string; smtpPort: number; smtpUser: string; smtpPass: string; trackingDomain?: string } | null = null;
  if (prospect.workspaceId) {
    const { getNextSendingAccount } = await import("@/lib/email-account-rotation");
    const account = await getNextSendingAccount(prospect.workspaceId);
    if (account) {
      multiSenderAccount = account;
    }
  }

  // Plus de repli vers le SMTP principal : sans boîte d'envoi disponible, l'envoi attend le lendemain
  if (!multiSenderAccount) {
    return { success: false, error: NO_SENDER_AVAILABLE, deferred: true };
  }

  const senderInfo = await getSenderInfo(prospect.workspaceId);

  // LCAP : pas de courriel commercial sans l'adresse postale de l'entreprise
  const missingAddress = missingPostalAddressFields(senderInfo.companyInfo);
  if (missingAddress.length > 0) {
    return { success: false, error: postalAddressError(missingAddress) };
  }

  // Expéditeur = la boîte d'envoi (From et Reply-To : les réponses y arrivent et y sont détectées en IMAP)
  {
    const { decrypt: dec } = await import("@/lib/crypto");
    const fromName = multiSenderAccount.displayName || senderInfo.companyInfo.name || "";
    const fromEmail = multiSenderAccount.email;
    senderInfo.from = fromName ? `"${fromName}" <${fromEmail}>` : fromEmail;
    senderInfo.replyTo = fromEmail;
    senderInfo.provider = "smtp";
    senderInfo.smtp = {
      host: multiSenderAccount.smtpHost,
      port: multiSenderAccount.smtpPort,
      secure: multiSenderAccount.smtpPort === 465,
      auth: {
        user: multiSenderAccount.smtpUser,
        pass: dec(multiSenderAccount.smtpPass) || multiSenderAccount.smtpPass,
      },
    };
  }

  // Block if no sender email configured
  const senderEmail = senderInfo.replyTo || senderInfo.from.match(/<(.+)>/)?.[1] || senderInfo.from;
  if (!senderEmail || !senderEmail.includes("@")) {
    return { success: false, error: "Aucun email de contact configuré. Allez dans Paramètres → Entreprise." };
  }

  // Auto-detect campaign if not provided
  let resolvedCampaignId = campaignId || null;
  if (!resolvedCampaignId) {
    const campaignContact = await prisma.campaignContact.findFirst({
      where: { prospectId },
      orderBy: { createdAt: "desc" },
      select: { campaignId: true },
    });
    if (campaignContact) resolvedCampaignId = campaignContact.campaignId;
  }

  const fuIndex = options?.followUpIndex ?? 0;
  // Message-ID posé par nous : les réponses (In-Reply-To / References) et les rebonds s'y rattachent
  const messageId = generateMessageId(multiSenderAccount.email);
  const activity = await prisma.emailActivity.create({
    data: {
      prospectId,
      campaignId: resolvedCampaignId,
      emailAccountId: multiSenderAccount.id,
      messageId,
      emailSubject: subject,
      emailBody: body,
      sentAt: new Date(),
      isFollowUp: fuIndex > 0,
      followUpIndex: fuIndex,
    },
  });

  const appUrl = process.env.APP_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined)
    || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);
  if (!appUrl) {
    console.warn("[email-sender] APP_URL not set — tracking pixel and unsubscribe link will be missing");
  }
  // Use custom tracking domain if configured (e.g. https://track.clientdomain.com)
  // Falls back to appUrl for tracking URLs
  const trackingBase = senderInfo.trackingDomain
    ? (senderInfo.trackingDomain.startsWith("http") ? senderInfo.trackingDomain : `https://${senderInfo.trackingDomain}`)
    : appUrl;
  const trackingPixelUrl = trackingBase
    ? `${trackingBase}/api/track/open/${activity.id}`
    : undefined;
  const unsubscribeUrl = trackingBase
    ? `${trackingBase}/api/track/unsubscribe/${activity.id}`
    : undefined;

  const trackLink = trackingBase ? (url: string) => buildClickUrl(trackingBase, activity.id, url) : undefined;
  const html = wrapInEmailTemplate(body, senderInfo.companyInfo, trackingPixelUrl, unsubscribeUrl, senderInfo.logoEnabled, trackLink);
  const text = body + getTextFooter(senderInfo.companyInfo, unsubscribeUrl);

  try {
    // Prospection : toujours par la boîte d'envoi (SMTP), jamais Gmail OAuth / Resend / SMTP principal
    await sendViaSmtp(prospect.email, subject, html, text, senderInfo, unsubscribeUrl, messageId);

    await prisma.prospect.update({
      where: { id: prospectId },
      data: { status: "CONTACTED" },
    });

    // Record multi-sender account usage
    if (multiSenderAccount) {
      const { recordAccountSend } = await import("@/lib/email-account-rotation");
      await recordAccountSend(multiSenderAccount.id, activity.id);
    }

    // Update campaign lastSentAt so follow-ups appear in calendar (section 2a)
    if (resolvedCampaignId) {
      await prisma.campaign.update({
        where: { id: resolvedCampaignId },
        data: { lastSentAt: new Date(), status: "ACTIVE" },
      });
    }

    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Send failed";
    const hardBounce = isHardRecipientRejection(error);

    if (hardBounce) {
      // Adresse refusée définitivement par le serveur : vrai rebond
      await prisma.emailActivity.update({
        where: { id: activity.id },
        data: { bounce: true },
      });
    } else {
      // Erreur d'envoi passagère (mot de passe SMTP, délai, 421…) : aucun courriel n'est parti.
      // On retire la ligne pour que le prospect ne soit ni bloqué comme « rebond »
      // ni compté comme « déjà envoyé » ; il sera réessayé au prochain envoi.
      await prisma.emailActivity.delete({ where: { id: activity.id } });
      console.error(`[email-sender] Échec d'envoi (pas un rebond) → ${prospect.email}: ${errorMessage}`);
    }

    if (multiSenderAccount) {
      if (hardBounce) {
        // Rebonds réels : pause automatique du compte après 10
        const updated = await prisma.emailAccount.update({
          where: { id: multiSenderAccount.id },
          data: {
            bounceCount: { increment: 1 },
            lastError: errorMessage,
          },
        });
        if (updated.bounceCount >= 10 && updated.status !== "PAUSED") {
          await prisma.emailAccount.update({
            where: { id: multiSenderAccount.id },
            data: { status: "PAUSED", lastError: "Auto-paused: trop de bounces" },
          });
        }
      } else {
        // Identifiants SMTP refusés : chaque envoi échouerait, on met le compte en pause tout de suite
        const authFailed = (error as { code?: string } | null)?.code === "EAUTH";
        await prisma.emailAccount.update({
          where: { id: multiSenderAccount.id },
          data: authFailed
            ? { status: "PAUSED", lastError: `Auto-paused: authentification SMTP refusée — ${errorMessage}` }
            : { lastError: errorMessage },
        });
      }
    }

    return {
      success: false,
      error: error instanceof Error ? error.message : "Send failed",
    };
  }
}

export function getRandomDelay(): number {
  return (
    (Math.floor(
      Math.random() * (EMAIL_DELAY_MAX_SECONDS - EMAIL_DELAY_MIN_SECONDS)
    ) +
      EMAIL_DELAY_MIN_SECONDS) *
    1000
  );
}

/**
 * Bouton « Tester » d'une campagne : part d'une boîte d'envoi (rotation normale), compte dans sa journée.
 * Jamais le SMTP principal (Paramètres → Courriel) ni Resend ; sans boîte disponible → refusé.
 */
export async function sendTestFromSendingAccount(
  workspaceId: string,
  msg: { to: string; subject: string; html: string; text: string; attachments?: object[]; fallbackName?: string }
): Promise<{ success: boolean; error?: string; from?: string }> {
  const account = await getNextSendingAccount(workspaceId);
  if (!account) return { success: false, error: NO_SENDER_AVAILABLE };
  const name = account.displayName || msg.fallbackName || "";
  const from = name ? `"${name}" <${account.email}>` : account.email;
  const transporter = nodemailer.createTransport({
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpPort === 465,
    auth: { user: account.smtpUser, pass: decrypt(account.smtpPass) || account.smtpPass },
  });
  await transporter.sendMail({
    from,
    replyTo: account.email,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    attachments: msg.attachments ?? [],
  });
  await recordTestSend(account.id);
  return { success: true, from: account.email };
}
