"use client";

// Page Appels, onglet « Tableau » : choix de la campagne en entrant, puis une ligne par prospect.
// Colonnes : Entreprise, Ville, Courriel, Numéro, Avis, Statut courriel, Appels (aucune réponse / une réponse),
// Info (follow up, booked demo, not interested, closed → Pipeline) et Détails (texte libre).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Phone, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { CALL_INFO, CONNECTED_OUTCOMES, NO_ANSWER_OUTCOMES, type CallInfo } from "@/lib/call-options";
import { ToastContainer } from "@/components/ui/toast";

const LAST_CAMPAIGN_KEY = "leadnova.calls.lastCampaign";

interface CampaignOption { id: string; number: number; name: string; count?: number }

export interface CallRow {
  id: string;
  companyName: string;
  ownerName: string | null;
  city: string | null;
  email: string | null;
  emailGuessed: boolean;
  phone: string | null;
  reviewCount: number | null;
  emailStatus: string | null;
  salesStage: string | null;
  lastCallAt: string | null;
  lastCallOutcome: string | null;
  callInfo: CallInfo | null;
  callDetails: string | null;
  callCount: number;
}

const EMAIL_STATUS: Record<string, { label: string; cls: string }> = {
  valid: { label: "Valide", cls: "bg-success-subtle text-success" },
  invalid: { label: "Invalide", cls: "bg-danger-subtle text-danger" },
  risky: { label: "Risqué", cls: "bg-warning-subtle text-warning" },
  "catch-all": { label: "Catch-all", cls: "bg-warning-subtle text-warning" },
  disposable: { label: "Jetable", cls: "bg-danger-subtle text-danger" },
  unknown: { label: "Inconnu", cls: "bg-background-subtle text-foreground-muted" },
};

const INFO_CLS: Record<CallInfo, string> = {
  FOLLOW_UP: "bg-primary-subtle text-primary border-primary/40",
  DEMO_BOOKED: "bg-success-subtle text-success border-success/40",
  CLOSED: "bg-success-subtle text-success border-success/40 font-semibold",
  NOT_INTERESTED: "bg-danger-subtle text-danger border-danger/40",
};

type Answer = "none" | "answered" | null;
function answerOf(outcome: string | null): Answer {
  if (!outcome) return null;
  if ((NO_ANSWER_OUTCOMES as readonly string[]).includes(outcome)) return "none";
  if (CONNECTED_OUTCOMES.has(outcome)) return "answered";
  return null;
}

function readLastCampaign(): string | null {
  try { return localStorage.getItem(LAST_CAMPAIGN_KEY); } catch { return null; }
}

// ─── Case « Détails » : texte en petit, enregistré quand on quitte la case ───
function DetailsCell({ value, onSave }: { value: string | null; onSave: (v: string) => void }) {
  // Valeur de départ seulement : la case est recréée (key) quand la valeur enregistrée change
  const [text, setText] = useState(value ?? "");
  return (
    <textarea
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => { if (text.trim() !== (value ?? "").trim()) onSave(text); }}
      placeholder="Ajouter des détails…"
      rows={1}
      maxLength={2000}
      className="w-full min-w-[180px] resize-y rounded border border-transparent bg-transparent px-1.5 py-1 text-[11px] leading-snug text-foreground placeholder:text-foreground-muted/60 hover:border-border focus:border-primary focus:bg-input focus:outline-none"
    />
  );
}

const Row = memo(function Row({
  r, index, onCall, onInfo, onDetails,
}: {
  r: CallRow; index: number;
  onCall: (id: string, answered: boolean) => void;
  onInfo: (id: string, info: CallInfo | null) => void;
  onDetails: (id: string, text: string) => void;
}) {
  const answer = answerOf(r.lastCallOutcome);
  const status = EMAIL_STATUS[r.emailStatus || "unknown"] ?? EMAIL_STATUS.unknown;
  return (
    <tr className="border-b border-border last:border-b-0 hover:bg-background-subtle/40 align-top">
      <td className="px-2 py-2 text-[11px] text-foreground-muted tabular-nums">{index + 1}</td>
      <td className="px-2 py-2">
        <div className="text-sm font-medium text-foreground leading-tight">{r.companyName}</div>
        {r.ownerName && <div className="text-[11px] text-foreground-muted">{r.ownerName}</div>}
      </td>
      <td className="px-2 py-2 text-xs text-foreground-secondary">{r.city || "—"}</td>
      <td className="px-2 py-2 text-xs">
        {r.email ? <span className={cn(r.emailGuessed ? "text-warning" : "text-foreground-secondary")} title={r.emailGuessed ? "Courriel deviné" : undefined}>{r.email}</span> : "—"}
      </td>
      <td className="px-2 py-2 text-xs whitespace-nowrap">
        {r.phone ? (
          <a href={`tel:${r.phone.replace(/[^\d+]/g, "")}`} className="inline-flex items-center gap-1 text-primary hover:underline">
            <Phone className="size-3" />{r.phone}
          </a>
        ) : "—"}
      </td>
      <td className="px-2 py-2 text-xs tabular-nums text-foreground-secondary text-right">{r.reviewCount ?? "—"}</td>
      <td className="px-2 py-2">
        <span className={cn("inline-block rounded px-1.5 py-0.5 text-[10px] font-medium", status.cls)}>{status.label}</span>
      </td>
      <td className="px-2 py-2">
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => onCall(r.id, false)}
            className={cn(
              "rounded border px-2 py-1 text-[11px] whitespace-nowrap transition-colors",
              answer === "none" ? "border-warning/50 bg-warning-subtle text-warning font-medium" : "border-border text-foreground-secondary hover:bg-background-subtle"
            )}
          >
            Aucune réponse
          </button>
          <button
            type="button"
            onClick={() => onCall(r.id, true)}
            className={cn(
              "rounded border px-2 py-1 text-[11px] whitespace-nowrap transition-colors",
              answer === "answered" ? "border-success/50 bg-success-subtle text-success font-medium" : "border-border text-foreground-secondary hover:bg-background-subtle"
            )}
          >
            Une réponse
          </button>
        </div>
        {r.callCount > 0 && (
          <div className="mt-0.5 text-[10px] text-foreground-muted">
            {r.callCount} appel{r.callCount > 1 ? "s" : ""}
            {r.lastCallAt && ` · ${new Date(r.lastCallAt).toLocaleDateString("fr-CA", { day: "numeric", month: "short" })}`}
          </div>
        )}
      </td>
      <td className="px-2 py-2">
        <select
          value={r.callInfo ?? ""}
          onChange={(e) => onInfo(r.id, (e.target.value || null) as CallInfo | null)}
          aria-label="Statut d'appel"
          className={cn(
            "h-7 rounded border px-1.5 text-[11px] focus:outline-none focus:border-primary",
            r.callInfo ? INFO_CLS[r.callInfo] : "border-border bg-transparent text-foreground-muted"
          )}
        >
          <option value="">—</option>
          {(Object.keys(CALL_INFO) as CallInfo[]).map((k) => <option key={k} value={k}>{CALL_INFO[k]}</option>)}
        </select>
      </td>
      <td className="px-2 py-1.5">
        <DetailsCell key={r.callDetails ?? ""} value={r.callDetails} onSave={(v) => onDetails(r.id, v)} />
      </td>
    </tr>
  );
});

export function CallsTable() {
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" } | null>(null);
  const showToast = useCallback((message: string, type: "success" | "error") => setToast({ message, type }), []);
  const [campaigns, setCampaigns] = useState<CampaignOption[]>([]);
  const [campaignsLoaded, setCampaignsLoaded] = useState(false);
  const [lastChoice] = useState<string | null>(() => (typeof window === "undefined" ? null : readLastCampaign()));
  const [campaign, setCampaign] = useState<string | null>(null); // null = pas encore choisie
  const [rows, setRows] = useState<CallRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [onlyPhone, setOnlyPhone] = useState(true);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    fetch("/api/campaigns?overview=1")
      .then((r) => (r.ok ? r.json() : []))
      .then((data: (CampaignOption & { overview?: { contacts?: number } | null })[]) => {
        const list = Array.isArray(data) ? data : [];
        setCampaigns(list.map((c) => ({ id: c.id, number: c.number, name: c.name, count: c.overview?.contacts })).sort((a, b) => a.number - b.number));
      })
      .catch(() => {})
      .finally(() => setCampaignsLoaded(true));
  }, []);

  const load = useCallback(async (c: string) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/calls/list?campaignId=${encodeURIComponent(c)}`);
      if (res.ok) setRows((await res.json()).rows);
      else showToast("Impossible de charger les prospects", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const choose = useCallback((c: string) => {
    try { localStorage.setItem(LAST_CAMPAIGN_KEY, c); } catch {}
    setCampaign(c);
    void load(c);
  }, [load]);

  const patchRow = (id: string, patch: Partial<CallRow>) => setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const onCall = useCallback(async (id: string, answered: boolean) => {
    const before = rowsRef.current.find((r) => r.id === id);
    const outcome = answered ? "CONNECTED" : "NO_ANSWER";
    patchRow(id, { lastCallOutcome: outcome, lastCallAt: new Date().toISOString(), callCount: (before?.callCount ?? 0) + 1 });
    const res = await fetch("/api/prospects/calls", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prospectId: id, outcome }),
    }).catch(() => null);
    if (!res?.ok) {
      if (before) patchRow(id, before);
      showToast("Appel non enregistré", "error");
    }
  }, [showToast]);

  const onInfo = useCallback(async (id: string, info: CallInfo | null) => {
    const before = rowsRef.current.find((r) => r.id === id);
    patchRow(id, { callInfo: info });
    const res = await fetch("/api/calls/prospect", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prospectId: id, callInfo: info }),
    }).catch(() => null);
    if (!res?.ok) {
      if (before) patchRow(id, before);
      showToast("Statut d'appel non enregistré", "error");
      return;
    }
    const out = await res.json();
    patchRow(id, { salesStage: out.salesStage ?? null });
    if (info === "DEMO_BOOKED") showToast("Booked demo → Pipeline : « Closing call prévu »", "success");
    if (info === "CLOSED") showToast("Closed → Pipeline : « Payant »", "success");
    if (info === "NOT_INTERESTED") showToast("Not interested → Pipeline : « Perdu »", "success");
  }, [showToast]);

  const onDetails = useCallback(async (id: string, text: string) => {
    patchRow(id, { callDetails: text.trim() || null });
    const res = await fetch("/api/calls/prospect", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prospectId: id, callDetails: text }),
    }).catch(() => null);
    if (!res?.ok) showToast("Détails non enregistrés", "error");
  }, [showToast]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (onlyPhone && !r.phone) return false;
      if (!needle) return true;
      return [r.companyName, r.ownerName, r.city, r.email, r.phone].some((v) => v?.toLowerCase().includes(needle));
    });
  }, [rows, q, onlyPhone]);

  const campaignLabel = campaign === "" ? "Toutes les campagnes" : campaign === "none" ? "Aucune campagne"
    : (() => { const c = campaigns.find((x) => x.id === campaign); return c ? `#${c.number} — ${c.name}` : "Campagne"; })();

  return (
    <div className="space-y-3">
      <ToastContainer toast={toast} onClose={() => setToast(null)} />
      {/* Question à l'arrivée : quelle campagne appeler ? */}
      {campaign === null && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-md p-5">
            <h2 className="text-lg font-semibold text-foreground mb-1">Quelle campagne veux-tu appeler ?</h2>
            <p className="text-sm text-foreground-muted mb-4">Tu pourras changer ensuite avec le filtre « Campagne ».</p>
            {!campaignsLoaded ? (
              <p className="text-sm text-foreground-muted py-6 text-center">Chargement des campagnes…</p>
            ) : (
              <div className="flex flex-col gap-1.5 max-h-[60vh] overflow-y-auto">
                {[
                  ...campaigns.map((c) => ({ value: c.id, label: `#${c.number} — ${c.name}`, hint: c.count != null ? `${c.count} prospect${c.count > 1 ? "s" : ""}` : "" })),
                  { value: "", label: "Toutes les campagnes", hint: "tous les prospects" },
                  { value: "none", label: "Aucune campagne", hint: "prospects sans campagne" },
                ].map((opt) => {
                  const isLast = lastChoice === opt.value;
                  return (
                    <button
                      key={opt.value || "all"}
                      autoFocus={isLast}
                      onClick={() => choose(opt.value)}
                      className={cn(
                        "flex items-center justify-between gap-3 text-left px-3 py-2.5 rounded-md border text-sm transition-colors",
                        isLast ? "border-primary bg-primary-subtle text-foreground" : "border-border hover:bg-card-hover text-foreground"
                      )}
                    >
                      <span className="truncate font-medium">{opt.label}</span>
                      <span className="shrink-0 text-xs text-foreground-muted">{isLast ? "dernier choix · " : ""}{opt.hint}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Barre : campagne, recherche, filtre téléphone */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={campaign ?? ""}
          onChange={(e) => choose(e.target.value)}
          aria-label="Campagne"
          className="h-8 rounded-md border border-border bg-input px-2 text-sm text-foreground"
        >
          {campaigns.map((c) => <option key={c.id} value={c.id}>#{c.number} — {c.name}</option>)}
          <option value="">Toutes les campagnes</option>
          <option value="none">Aucune campagne</option>
        </select>
        <div className="relative">
          <Search className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-foreground-muted" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Rechercher (entreprise, ville, numéro…)"
            className="h-8 w-64 rounded-md border border-border bg-input pl-7 pr-2 text-sm text-foreground"
          />
        </div>
        <label className="flex items-center gap-1.5 text-xs text-foreground-secondary cursor-pointer">
          <input type="checkbox" checked={onlyPhone} onChange={(e) => setOnlyPhone(e.target.checked)} className="accent-primary" />
          Avec numéro seulement
        </label>
        <span className="ml-auto text-xs text-foreground-muted">
          {campaign !== null && `${campaignLabel} · `}{visible.length} prospect{visible.length > 1 ? "s" : ""}
        </span>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full text-left">
          <thead className="bg-background-subtle text-[11px] uppercase tracking-wide text-foreground-muted">
            <tr>
              <th className="px-2 py-2 w-8">#</th>
              <th className="px-2 py-2">Entreprise</th>
              <th className="px-2 py-2">Ville</th>
              <th className="px-2 py-2">Courriel</th>
              <th className="px-2 py-2">Numéro</th>
              <th className="px-2 py-2 text-right">Avis</th>
              <th className="px-2 py-2">Statut courriel</th>
              <th className="px-2 py-2">Appels</th>
              <th className="px-2 py-2">Info</th>
              <th className="px-2 py-2 min-w-[200px]">Détails</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={10} className="px-3 py-10 text-center text-sm text-foreground-muted">Chargement…</td></tr>
            ) : visible.length === 0 ? (
              <tr><td colSpan={10} className="px-3 py-10 text-center text-sm text-foreground-muted">
                {campaign === null ? "Choisis une campagne." : onlyPhone && rows.length > 0 ? "Aucun prospect avec un numéro (décoche « Avec numéro seulement »)." : "Aucun prospect."}
              </td></tr>
            ) : (
              visible.map((r, i) => <Row key={r.id} r={r} index={i} onCall={onCall} onInfo={onInfo} onDetails={onDetails} />)
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
