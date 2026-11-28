import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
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

    // Données d'exemple (« Acme Corp »), puis envoi identique à une vraie campagne
    const interpolatedSubject = "[TEST] " + interpolate(subject, companySettings);
    const interpolatedBody = interpolate(body, companySettings);

    // Boîte d'envoi (rotation normale), même From / Reply-To / en-têtes / pied / désabonnement qu'une
    // campagne ; jamais le SMTP principal ni Resend
    const result = await sendTestFromSendingAccount(ctx.workspaceId, {
      to,
      subject: interpolatedSubject,
      body: interpolatedBody,
    });
    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 409 });
    }

    return NextResponse.json({ success: true, from: result.from });
  } catch (error) {
    console.error("Test email error:", error);
    return handleWorkspaceError(error);
  }
}
