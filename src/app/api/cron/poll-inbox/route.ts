import { NextRequest, NextResponse } from "next/server";
import { pollAllInboxes } from "@/lib/imap-poller";

// POST /api/cron/poll-inbox — réponses et rebonds dans l'IMAP de chaque boîte d'envoi.
// ?days=30 : rattrapage ponctuel (relit jusqu'à 30 jours de courriels entrants ; déjà traités = ignorés).
export async function POST(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const days = Number(req.nextUrl.searchParams.get("days")) || undefined;
    const result = await pollAllInboxes({ days });
    return NextResponse.json(result);
  } catch (error) {
    console.error("[cron/poll-inbox]", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Poll failed" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
