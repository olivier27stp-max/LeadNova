import nodemailer from "nodemailer";
import { buildClickUrl } from "@/lib/tracking";
import { prisma } from "./db";
import { dailyEmailCeiling, EMAIL_DELAY_MIN_SECONDS, EMAIL_DELAY_MAX_SECONDS } from "./config";
import { isHolidayPause } from "./sending-ramp";
import { campaignDailyMax, getHolidayPause, workspaceSendingCapacity } from "./sending-ramp-server";
import { wrapInEmailTemplate, getTextFooter, getCampaignLogo, type CompanyInfo } from "./email-template";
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
  /** Paramètres → Automatisation → Suivi des ouvertures (défaut : désactivé → aucun pixel) */
  trackOpens?: boolean;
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
    const automationSettings = data?.automation as Record<string, unknown> | null;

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

    const trackOpens = automationSettings?.trackOpens === true;

    return { from, replyTo, logoUrl, logoEnabled, trackOpens, provider, smtp, companyInfo, workspaceId, trackingDomain };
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
  // Logo défini et trouvé → pièce jointe CID ; sinon aucune pièce jointe (et pas d'<img> dans le gabarit)
  const logo = getCampaignLogo(senderInfo.logoUrl, senderInfo.logoEnabled);
  const attachments: object[] = logo ? [logo] : [];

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

async function getTodaySentCount(workspaceId?: string | null): Promise<number> {
  // Journée = heure du Québec (le serveur tourne en UTC).
  // Les échecs d'envoi ne laissent plus de ligne ; un vrai rebond a bien été envoyé et compte.
  return prisma.emailActivity.count({
    where: {
      sentAt: { gte: startOfQuebecDay() },
      ...(workspaceId ? { prospect: { workspaceId } } : {}),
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

type SendingAccount = { email: string; displayName: string | null; smtpHost: string; smtpPort: number; smtpUser: string; smtpPass: string };

/** Expéditeur = la boîte d'envoi : From, Reply-To et SMTP de la boîte (jamais le SMTP principal). */
function applySendingAccount(senderInfo: SenderInfo, account: SendingAccount): void {
  const fromName = account.displayName || senderInfo.companyInfo.name || "";
  senderInfo.from = fromName ? `"${fromName}" <${account.email}>` : account.email;
  senderInfo.replyTo = account.email;
  senderInfo.provider = "smtp";
  senderInfo.smtp = {
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpPort === 465,
    auth: { user: account.smtpUser, pass: decrypt(account.smtpPass) || account.smtpPass },
  };
}

/**
 * Corps HTML + texte d'un courriel de campagne : gabarit, pied (signature, adresse LCAP), lien de
 * désabonnement, pixel d'ouverture et liens suivis. `trackingId` = id de l'EmailActivity
 * (ou un id de test : les routes de suivi ignorent un id inconnu).
 */
function composeCampaignEmail(senderInfo: SenderInfo, body: string, trackingId: string): { html: string; text: string; unsubscribeUrl?: string } {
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
  // Pixel seulement si le suivi des ouvertures est activé ; clics et désabonnement indépendants
  const trackingPixelUrl = trackingBase && senderInfo.trackOpens ? `${trackingBase}/api/track/open/${trackingId}` : undefined;
  const unsubscribeUrl = trackingBase ? `${trackingBase}/api/track/unsubscribe/${trackingId}` : undefined;
  const trackLink = trackingBase ? (url: string) => buildClickUrl(trackingBase, trackingId, url) : undefined;
  const hasLogo = !!getCampaignLogo(senderInfo.logoUrl, senderInfo.logoEnabled);
  const html = wrapInEmailTemplate(body, senderInfo.companyInfo, trackingPixelUrl, unsubscribeUrl, hasLogo, trackLink);
  const text = body + getTextFooter(senderInfo.companyInfo, unsubscribeUrl);
  return { html, text, unsubscribeUrl };
}

export const HOLIDAY_PAUSE_ACTIVE = "Pause des Fêtes (Paramètres → Automatisation) — envois de campagne reportés à la reprise";
export const CAMPAIGN_DAILY_MAX_REACHED = "Maximum par jour de la campagne atteint — suite reportée au lendemain";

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
  const ceiling = dailyEmailCeiling();
  if (!workspaceId) {
    const sentToday = await getTodaySentCount();
    if (ceiling !== null && sentToday >= ceiling) {
      return { allowed: false, reason: `Limite globale atteinte (${sentToday}/${ceiling})`, sentToday };
    }
    return { allowed: true, sentToday };
  }

  const sentToday = await getTodaySentCount(workspaceId);
  if (isHolidayPause(await getHolidayPause(workspaceId))) {
    return { allowed: false, reason: HOLIDAY_PAUSE_ACTIVE, sentToday };
  }
  // Limite globale = somme des paliers des boîtes (plafond DAILY_EMAIL_LIMIT seulement s'il dépasse 100)
  const capacity = await workspaceSendingCapacity(workspaceId);
  const limit = ceiling !== null ? Math.min(capacity, ceiling) : capacity;
  if (sentToday >= limit) {
    return { allowed: false, reason: NO_SENDER_AVAILABLE, sentToday }; // somme des paliers atteinte
  }
  if (!(await hasSendingCapacity(workspaceId))) {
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

  // Pause des Fêtes : la campagne attend la reprise (reporté, jamais perdu)
  if (prospect.workspaceId && isHolidayPause(await getHolidayPause(prospect.workspaceId))) {
    return { success: false, error: HOLIDAY_PAUSE_ACTIVE, deferred: true };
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
  applySendingAccount(senderInfo, multiSenderAccount);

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

  // Maximum par jour de la campagne (somme des paliers, ou valeur manuelle plus basse) : suite demain
  if (resolvedCampaignId && prospect.workspaceId) {
    const { max } = await campaignDailyMax(resolvedCampaignId, prospect.workspaceId);
    const sentForCampaign = await prisma.emailActivity.count({
      where: { campaignId: resolvedCampaignId, sentAt: { gte: startOfQuebecDay() } },
    });
    if (sentForCampaign >= max) return { success: false, error: CAMPAIGN_DAILY_MAX_REACHED, deferred: true };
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

  const { html, text, unsubscribeUrl } = composeCampaignEmail(senderInfo, body, activity.id);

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
        data: { bounce: true, bouncedAt: new Date() },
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
 * Bouton « Tester » d'une campagne : envoyé EXACTEMENT comme un courriel de campagne — même boîte
 * d'envoi (rotation normale), From, Reply-To, Message-ID, en-têtes List-Unsubscribe, pied et lien de
 * désabonnement. Jamais le SMTP principal ni Resend ; sans boîte disponible → refusé.
 * Seule différence : PAS de garde LCAP. Un test se fait vers sa propre adresse, pas vers un prospect :
 * il part même sans adresse postale (le pied n'a alors pas de ligne d'adresse). Les vrais envois de
 * campagne, eux, restent bloqués sans adresse complète (sendEmail, planification, activation).
 * Compte dans la journée de la boîte (journal « test »), sans créer d'envoi de campagne.
 */
export async function sendTestFromSendingAccount(
  workspaceId: string,
  msg: { to: string; subject: string; body: string }
): Promise<{ success: boolean; error?: string; from?: string }> {
  const account = await getNextSendingAccount(workspaceId);
  if (!account) return { success: false, error: NO_SENDER_AVAILABLE };

  const senderInfo = await getSenderInfo(workspaceId);
  applySendingAccount(senderInfo, account);
  const { html, text, unsubscribeUrl } = composeCampaignEmail(senderInfo, msg.body, `test-${account.id}-${Date.now().toString(36)}`);
  await sendViaSmtp(msg.to, msg.subject, html, text, senderInfo, unsubscribeUrl, generateMessageId(account.email));
  await recordTestSend(account.id);
  return { success: true, from: account.email };
}
