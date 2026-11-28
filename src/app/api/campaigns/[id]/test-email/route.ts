import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { wrapInEmailTemplate, getTextFooter, getLogoAttachment, type CompanyInfo } from "@/lib/email-template";
import { sendTestFromSendingAccount } from "@/lib/email-sender";

// ─── Types ───────────────────────────────────────────────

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
  emailSignature?: string;
}

function titleCase(str: string): string {
  return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

function interpolate(
  template: string,
  company: CompanySettings
): string {
  return template
    .replace(/\{\{company_name\}\}/g, "Acme Corp")
    .replace(/\{\{city\}\}/g, titleCase("Montréal"))
    .replace(/\{\{contact_name\}\}/g, "Madame, Monsieur")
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

// POST /api/campaigns/[id]/test-email
// Body: { to: string, type: "main" | "followup" }
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspaceContext();
    const { id } = await params;
    const { to, type } = await req.json();

    if (!to || !to.includes("@")) {
      return NextResponse.json({ error: "Adresse email invalide" }, { status: 400 });
    }

    // Fetch campaign
    const campaign = await prisma.campaign.findFirst({
      where: { id, workspaceId: ctx.workspaceId },
    });

    if (!campaign) {
      return NextResponse.json({ error: "Campagne introuvable" }, { status: 404 });
    }

    const subject = type === "followup" ? campaign.followUpSubject : campaign.emailSubject;
    const body = type === "followup" ? campaign.followUpBody : campaign.emailBody;

    if (!subject || !body) {
      return NextResponse.json(
        { error: type === "followup" ? "Le follow-up n'est pas configuré" : "Le message principal n'est pas configuré" },
        { status: 400 }
      );
    }

    // Load settings
    const settingsRecord = await prisma.appSettings.findUnique({
      where: { workspaceId: ctx.workspaceId },
    });
    const settingsData = settingsRecord?.data as Record<string, unknown> | null;
    const companySettings = (settingsData?.company || {}) as CompanySettings;
    const emailSettings = (settingsData?.email || {}) as Record<string, string>;

    // Interpolate with sample data
    const interpolatedSubject = "[TEST] " + interpolate(subject, companySettings);
    const interpolatedBody = interpolate(body, companySettings);

    // Build company info for template
    const companyInfo: CompanyInfo = {
      name: companySettings.name || undefined,
      email: companySettings.email || undefined,
      phone: companySettings.phone || undefined,
      website: companySettings.website || undefined,
      address: companySettings.address || undefined,
      city: companySettings.city || undefined,
      province: companySettings.province || undefined,
      postalCode: companySettings.postalCode || undefined,
      country: companySettings.country || undefined,
      emailSignature: companySettings.emailSignature || undefined,
    };

    const logoUrl = emailSettings?.logoUrl || undefined;
    const logoEnabled = emailSettings?.logoEnabled !== undefined
      ? String(emailSettings.logoEnabled) !== "false"
      : true;

    const html = wrapInEmailTemplate(interpolatedBody, companyInfo, undefined, undefined, logoEnabled);
    const text = interpolatedBody + getTextFooter(companyInfo, undefined);

    const attachments: object[] = [];
    if (logoEnabled && logoUrl) {
      const logoAttachment = getLogoAttachment(logoUrl);
      if (logoAttachment) attachments.push(logoAttachment);
    }

    // Expéditeur = une boîte d'envoi (rotation normale) ; jamais le SMTP principal ni Resend
    const result = await sendTestFromSendingAccount(ctx.workspaceId, {
      to,
      subject: interpolatedSubject,
      html,
      text,
      attachments,
      fallbackName: companySettings.name,
    });
    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 409 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Test email error:", error);
    return handleWorkspaceError(error);
  }
}
