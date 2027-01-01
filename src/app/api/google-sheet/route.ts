import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceContext, handleWorkspaceError } from "@/lib/workspace";
import { googleSheetCsvUrl } from "@/lib/sheet-import";

const MAX_BYTES = 10 * 1024 * 1024;
const PRIVATE = "Cette feuille est privée. Dans Google Sheets : Partager → Accès général → « Tous les utilisateurs disposant du lien ». Ou télécharge-la (Fichier → Télécharger → .xlsx) et dépose le fichier ici.";

// POST { url } : lit une feuille Google partagée par lien (export CSV, sans compte ni clé)
export async function POST(request: NextRequest) {
  try {
    await requireWorkspaceContext();
    const { url } = (await request.json()) as { url?: unknown };
    const csvUrl = typeof url === "string" ? googleSheetCsvUrl(url) : null;
    if (!csvUrl) return NextResponse.json({ error: "Ce n'est pas un lien Google Sheets valide" }, { status: 400 });

    const res = await fetch(csvUrl, { signal: AbortSignal.timeout(20_000), cache: "no-store" }).catch(() => null);
    if (!res) return NextResponse.json({ error: "Google Sheets ne répond pas. Réessaie dans un instant." }, { status: 502 });
    if (res.status === 404) return NextResponse.json({ error: "Feuille introuvable. Vérifie le lien." }, { status: 404 });
    // Feuille privée : Google renvoie sa page de connexion (HTML) ou 401/403
    if (res.status === 401 || res.status === 403 || (res.ok && !res.headers.get("content-type")?.includes("text/csv"))) {
      return NextResponse.json({ error: PRIVATE }, { status: 403 });
    }
    if (!res.ok) return NextResponse.json({ error: `Google Sheets a refusé la lecture (${res.status})` }, { status: 502 });
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return NextResponse.json({ error: "Feuille trop grosse (10 Mo maximum)" }, { status: 413 });
    const csv = await res.text();
    if (csv.length > MAX_BYTES) return NextResponse.json({ error: "Feuille trop grosse (10 Mo maximum)" }, { status: 413 });
    return NextResponse.json({ csv });
  } catch (error) {
    return handleWorkspaceError(error);
  }
}
