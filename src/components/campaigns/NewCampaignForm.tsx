"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, FileSpreadsheet, Loader2, Upload, X } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/components/LanguageProvider";
import {
  IMPORT_FIELDS, MAX_IMPORT_ROWS, decodeCsv, guessMapping, mapRows, splitHeader,
  type ColumnMapping, type ImportField,
} from "@/lib/sheet-import";
import type { CampaignImportResult } from "@/lib/campaign-import";

interface Sheet { name: string; columns: string[]; rows: string[][] }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

async function parseCsv(name: string, csv: string): Promise<Sheet> {
  const Papa = (await import("papaparse")).default;
  return { name, ...splitHeader(Papa.parse<string[]>(csv, { skipEmptyLines: true }).data) };
}

async function readFile(file: File): Promise<Sheet[]> {
  const ext = file.name.split(".").pop()?.toLowerCase();
  const buffer = await file.arrayBuffer();
  if (ext === "xlsx" || ext === "xls") {
    const XLSX = await import("xlsx");
    const wb = XLSX.read(buffer, { type: "array" });
    return wb.SheetNames.map((name) => ({
      name,
      // raw: false → valeurs telles qu'affichées dans Excel (téléphones, dates)
      ...splitHeader(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "", raw: false })),
    }));
  }
  if (ext === "csv" || ext === "tsv" || ext === "txt") return [await parseCsv(file.name, decodeCsv(buffer))];
  throw new Error("Format non supporté. Utilise un fichier CSV, TSV, XLS ou XLSX.");
}

/** Création d'une campagne, avec une liste de prospects facultative (fichier ou lien Google Sheets). */
export function NewCampaignForm<C extends { id: string; name: string }>({ onCreated, onImported, onClose }: {
  onCreated: (campaign: C) => void;
  onImported: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [active, setActive] = useState(0);
  const [mapping, setMapping] = useState<ColumnMapping>([]);
  const [busy, setBusy] = useState<"read" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<C | null>(null);
  const [result, setResult] = useState<CampaignImportResult | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Verrou synchrone : double-clic ou Entrée répétée arrivent avant le prochain rendu
  const lock = useRef(false);

  const sheet = sheets[active];
  const mapped = useMemo(
    () => (sheet ? mapRows(sheet.columns, sheet.rows, mapping) : { prospects: [], withoutName: 0 }),
    [sheet, mapping]
  );
  const withEmail = mapped.prospects.filter((p) => p.email).length;
  const hasCompany = mapping.includes("companyName");
  const tooMany = mapped.prospects.length > MAX_IMPORT_ROWS;
  const ready = !!name.trim() && (!sheet || (mapped.prospects.length > 0 && !tooMany));

  async function load(source: string, read: () => Promise<Sheet[]>) {
    if (lock.current) return;
    lock.current = true;
    setBusy("read");
    setError(null);
    try {
      const found = (await read()).filter((s) => s.rows.length > 0);
      if (!found.length) throw new Error("Aucune ligne de données trouvée dans ce fichier.");
      setSheets(found);
      setActive(0);
      setMapping(guessMapping(found[0].columns, found[0].rows));
      setSourceName(source);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Lecture impossible");
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  const loadFile = (file: File) => load(file.name, () => readFile(file));
  const loadLink = () => link.trim() && load("Google Sheets", async () => {
    const res = await fetch("/api/google-sheet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: link }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Lecture de la feuille impossible");
    return [await parseCsv("Google Sheets", data.csv)];
  });

  function clearList() {
    setSheets([]);
    setMapping([]);
    setLink("");
    setError(null);
  }

  function chooseField(column: number, field: ImportField | "") {
    // Un champ = une seule colonne (sauf les notes) : l'ancienne colonne passe à « Ignorer »
    setMapping((prev) => prev.map((f, i) => (i === column ? field : field && field !== "notes" && f === field ? "" : f)));
  }

  async function submit() {
    if (!ready || lock.current) return;
    lock.current = true;
    setBusy("save");
    setError(null);
    try {
      let campaign = created;
      if (!campaign) {
        const res = await fetch("/api/campaigns", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "La campagne n'a pas pu être créée");
        campaign = data as C;
        setCreated(campaign);
        onCreated(campaign);
      }
      if (!sheet) return onClose();
      const res = await fetch(`/api/campaigns/${campaign.id}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prospects: mapped.prospects, fileName: sourceName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`La campagne est créée, mais l'importation a échoué : ${data.error || res.status}. Tu peux réessayer sans créer de doublons.`);
      setResult(data);
      onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  if (result && created) {
    const total = result.created + result.existing;
    const ignored = [
      result.repeated > 0 && `${plural(result.repeated, "ligne répétée", "lignes répétées")} (même entreprise)`,
      result.archived > 0 && plural(result.archived, "prospect archivé", "prospects archivés"),
      result.blocked > 0 && `${result.blocked} avec un mot-clé bloqué`,
      mapped.withoutName > 0 && `${mapped.withoutName} sans nom d'entreprise`,
    ].filter(Boolean);
    return (
      <div className="p-4 rounded-lg border border-border bg-card flex items-start gap-3" role="status">
        <CheckCircle2 className="size-5 text-success shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0 text-sm">
          <p className="font-medium text-foreground">{plural(total, "prospect")} dans « {created.name} »</p>
          <p className="text-foreground-muted">{plural(result.created, "nouveau", "nouveaux")}, {result.existing} déjà dans LeadNova (sans doublon)</p>
          {ignored.length > 0 && <p className="text-foreground-muted">Ignorés : {ignored.join(", ")}</p>}
        </div>
        <Link href={`/campaigns/${created.id}`} className={buttonVariants({ size: "sm" })}>Ouvrir la campagne</Link>
        <Button variant="ghost" size="sm" onClick={onClose}>{t("common", "close")}</Button>
      </div>
    );
  }

  return (
    <div className="p-4 rounded-lg border border-border bg-card space-y-4">
      <div className="flex flex-wrap gap-2">
        <Input
          value={created ? created.name : name}
          disabled={!!created}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("campaigns", "campaignNamePlaceholder")}
          aria-label={t("campaigns", "campaignNamePlaceholder")}
          onKeyDown={(e) => e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing && submit()}
          className="flex-1 min-w-48"
        />
        <Button onClick={submit} variant="success" disabled={!ready || busy !== null}>
          {busy === "save" && <Loader2 className="animate-spin" />}
          {!sheet ? t("common", "create") : `${created ? "Réessayer l'importation de" : "Créer et importer"} ${plural(mapped.prospects.length, "prospect")}`}
        </Button>
        <Button variant="ghost" onClick={onClose} disabled={busy === "save"}>{t("common", "cancel")}</Button>
      </div>

      {!sheet ? (
        <div>
          <p className="text-sm font-medium text-foreground mb-2">Importer des prospects <span className="font-normal text-foreground-muted">(facultatif)</span></p>
          <div className="grid gap-3 md:grid-cols-2">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.tsv,.txt,.xlsx,.xls"
              className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = ""; }}
            />
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); const f = e.dataTransfer.files[0]; if (f) loadFile(f); }}
              className={`rounded-md border-2 border-dashed p-4 text-center cursor-pointer transition-colors hover:border-primary hover:bg-primary-subtle ${dragging ? "border-primary bg-primary-subtle" : "border-border"}`}
            >
              {busy === "read" ? <Loader2 className="size-5 mx-auto mb-1 animate-spin text-foreground-muted" /> : <Upload className="size-5 mx-auto mb-1 text-foreground-muted" />}
              <span className="block text-sm font-medium text-foreground">Dépose un fichier ou clique ici</span>
              <span className="block text-xs text-foreground-muted">CSV ou Excel (.xlsx, .xls)</span>
            </button>
            <div className="rounded-md border border-border p-4">
              <label htmlFor="sheet-link" className="block text-sm font-medium text-foreground mb-1.5">Ou colle un lien Google Sheets</label>
              <div className="flex gap-2">
                <Input
                  id="sheet-link"
                  type="url"
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && loadLink()}
                  placeholder="https://docs.google.com/spreadsheets/…"
                />
                <Button variant="secondary" onClick={loadLink} disabled={!link.trim() || busy !== null}>Charger</Button>
              </div>
              <p className="text-xs text-foreground-muted mt-1.5">La feuille doit être partagée avec « Tous les utilisateurs disposant du lien ».</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <FileSpreadsheet className="size-4 text-foreground-muted" />
            <span className="font-medium text-foreground truncate max-w-64">{sourceName}</span>
            {sheets.length > 1 && (
              <select
                aria-label="Onglet"
                value={active}
                disabled={busy !== null}
                onChange={(e) => { const i = Number(e.target.value); setActive(i); setMapping(guessMapping(sheets[i].columns, sheets[i].rows)); }}
                className="border border-border rounded-md px-2 py-1 text-xs bg-background text-foreground"
              >
                {sheets.map((s, i) => <option key={i} value={i}>{s.name} ({s.rows.length})</option>)}
              </select>
            )}
            <span className="text-foreground-muted">
              {plural(mapped.prospects.length, "prospect")} · {withEmail} avec courriel
              {hasCompany && mapped.withoutName > 0 && ` · ${mapped.withoutName} sans nom d'entreprise (ignorés)`}
            </span>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={clearList} disabled={busy !== null}><X /> Retirer la liste</Button>
          </div>
          {!hasCompany && <p className="text-sm text-danger" role="alert">Choisis la colonne qui contient le nom de l&apos;entreprise.</p>}
          {tooMany && <p className="text-sm text-danger" role="alert">Maximum {MAX_IMPORT_ROWS} prospects par liste. Divise le fichier en plusieurs parties.</p>}
          <p className="text-xs text-foreground-muted">Vérifie où va chaque colonne. Les colonnes non reconnues vont dans les notes.</p>
          <div className="border border-border rounded-md overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-background-subtle">
                <tr>
                  {sheet.columns.map((col, i) => (
                    <th key={i} className="text-left px-2 py-2 align-top min-w-36">
                      <span className="block font-medium text-foreground-muted truncate max-w-48 mb-1" title={col}>{col}</span>
                      <select
                        aria-label={`Champ pour la colonne ${col}`}
                        value={mapping[i] ?? ""}
                        disabled={busy !== null}
                        onChange={(e) => chooseField(i, e.target.value as ImportField | "")}
                        className={`w-full border border-border rounded px-1.5 py-1 font-normal bg-background ${mapping[i] ? "text-foreground" : "text-foreground-muted"}`}
                      >
                        <option value="">— Ignorer —</option>
                        {IMPORT_FIELDS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sheet.rows.slice(0, 4).map((row, r) => (
                  <tr key={r} className="border-t border-border">
                    {sheet.columns.map((_, i) => (
                      <td key={i} title={row[i]} className={`px-2 py-1.5 whitespace-nowrap max-w-48 truncate ${mapping[i] ? "text-foreground-secondary" : "text-foreground-muted line-through opacity-60"}`}>{row[i] || "—"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
    </div>
  );
}
