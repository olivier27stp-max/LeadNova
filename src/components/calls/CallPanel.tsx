"use client";

// Fiche d'appel : s'ouvre quand on clique 📞 (ou sur l'entreprise). Infos du prospect, commandes d'appel,
// résultat (aucune réponse → « Double dial »), Info, Détails, courriels envoyés, appels précédents, enregistrements.
// Flèches (ou ← / → au clavier) pour passer d'une fiche à l'autre ; Échap pour fermer.
import { useEffect, useState } from "react";
import {
  ChevronLeft, ChevronRight, X, Star, Phone, PhoneOff, MicOff, Mic, Grid3x3, RotateCcw, Globe, MapPin, Mail,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { CALL_INFO, CALL_OUTCOMES, CONNECTED_OUTCOMES, NO_ANSWER_OUTCOMES, type CallInfo } from "@/lib/call-options";
import { SALES_STAGES } from "@/lib/sales-stages";
import type { Dialer } from "./dialer";
import type { CallRow } from "./CallsTable";

interface Card {
  prospect: {
    id: string; companyName: string; industry: string | null; city: string | null; address: string | null; website: string | null;
    googleMapsUrl: string | null; ownerRole: string | null; notes: string | null; currentTool: string | null; competitorCrm: string | null;
    employeeCount: number | null; emailOpenCount: number; emailClickCount: number; siteVisitCount: number; callbackAt: string | null;
  };
  emails: Array<{
    id: string; sentAt: string; emailSubject: string; isFollowUp: boolean; followUpIndex: number; openCount: number; clickCount: number;
    repliedAt: string | null; replySentiment: string | null; replySnippet: string | null; campaign: { name: string } | null;
  }>;
  calls: Array<{ id: string; createdAt: string; outcome: string; whoAnswered: string | null; notes: string | null }>;
  recordings?: Array<{ id: string; createdAt: string; durationSec: number | null }>;
}

const SENTIMENT: Record<string, string> = {
  positive: "🟢 Positive", neutral: "💬 Neutre", negative: "🔴 Négative", out_of_office: "🏖️ Absent", unsubscribe: "🔕 Désabonnement", bounce: "↩️ Rebond",
};
const fmtDate = (d: string) => new Date(d).toLocaleDateString("fr-CA", { day: "numeric", month: "short" });
const fmtDuration = (s: number) => `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
const fmtDateTime = (d: string) => new Date(d).toLocaleString("fr-CA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function CallPanel({
  row, position, total, dialer, onPrev, onNext, onClose, onCall, onInfo, onDetails, onFavorite, onRecordings, reloadKey,
}: {
  row: CallRow; position: number; total: number; dialer: Dialer;
  onPrev: () => void; onNext: () => void; onClose: () => void;
  onCall: (id: string, answered: boolean) => void;
  onInfo: (id: string, info: CallInfo | null) => void;
  onDetails: (id: string, text: string) => void;
  onFavorite: (id: string) => void;
  /** Enregistrements de la fiche relus : la colonne « Enregistrement » du tableau suit */
  onRecordings?: (id: string, recordings: Array<{ id: string; durationSec: number | null }>) => void;
  reloadKey: number;
}) {
  const [card, setCard] = useState<Card | null>(null);
  const [details, setDetails] = useState(row.callDetails ?? "");
  const [showPad, setShowPad] = useState(false);
  const [refresh, setRefresh] = useState(0);

  // Fiche complète (courriels, appels précédents)
  useEffect(() => {
    let alive = true;
    fetch(`/api/calls/prospect?id=${encodeURIComponent(row.id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => {
        if (!alive) return;
        setCard(c);
        if (c?.recordings) onRecordings?.(row.id, c.recordings);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [row.id, reloadKey, refresh, onRecordings]);

  // Clavier : ← / → changent de fiche, Échap ferme (sauf pendant la saisie)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.tagName === "SELECT") return;
      if (e.key === "ArrowLeft") onPrev();
      else if (e.key === "ArrowRight") onNext();
      else if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onPrev, onNext, onClose]);

  const p = card?.prospect.id === row.id ? card.prospect : null;
  const answer = row.lastCallOutcome && (NO_ANSWER_OUTCOMES as readonly string[]).includes(row.lastCallOutcome) ? "none"
    : row.lastCallOutcome && CONNECTED_OUTCOMES.has(row.lastCallOutcome) ? "answered" : null;
  const onThisNumber = dialer.number === row.phone && dialer.state !== "idle";
  const live = onThisNumber && (dialer.state === "dialing" || dialer.state === "in-call");

  // Appel terminé sur ce numéro : l'enregistrement arrive de Twilio quelques secondes plus tard → fiche relue
  const justEnded = onThisNumber && dialer.state === "ended";
  useEffect(() => {
    if (!justEnded) return;
    const timers = [5_000, 15_000, 45_000].map((ms) => setTimeout(() => setRefresh((n) => n + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, [justEnded]);
  const controlsTitle = dialer.controls ? undefined : "Disponible quand le dialer Twilio sera branché";

  return (
    <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[520px] flex-col border-l border-border bg-card shadow-2xl">
      {/* En-tête : navigation, favori, fermer */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <button onClick={onPrev} disabled={position <= 0} className="rounded p-1.5 text-foreground-secondary hover:bg-background-subtle disabled:opacity-30" title="Fiche précédente (←)">
          <ChevronLeft className="size-4" />
        </button>
        <span className="text-xs tabular-nums text-foreground-muted">{position + 1} / {total}</span>
        <button onClick={onNext} disabled={position >= total - 1} className="rounded p-1.5 text-foreground-secondary hover:bg-background-subtle disabled:opacity-30" title="Fiche suivante (→)">
          <ChevronRight className="size-4" />
        </button>
        <button onClick={() => onFavorite(row.id)} className="ml-1 rounded p-1.5 hover:bg-background-subtle" title={row.callFavorite ? "Retirer des favoris" : "Ajouter aux favoris"}>
          <Star className={cn("size-4", row.callFavorite ? "fill-warning text-warning" : "text-foreground-muted")} />
        </button>
        <button onClick={onClose} className="ml-auto rounded p-1.5 text-foreground-secondary hover:bg-background-subtle" title="Fermer (Échap)">
          <X className="size-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {/* Identité */}
        <div>
          <h2 className="text-lg font-semibold leading-tight text-foreground">{row.companyName}</h2>
          {(row.ownerName || p?.ownerRole) && (
            <p className="text-sm text-foreground-secondary">{row.ownerName}{p?.ownerRole ? ` · ${p.ownerRole}` : ""}</p>
          )}
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-foreground-muted">
            {(p?.address || row.city) && <span className="flex items-center gap-1"><MapPin className="size-3" />{p?.address || row.city}</span>}
            {p?.industry && <span>{p.industry}</span>}
            {row.reviewCount != null && <span>⭐ {row.reviewCount} avis</span>}
            {row.salesStage && <span className="rounded bg-primary-subtle px-1.5 text-primary">{SALES_STAGES[row.salesStage as keyof typeof SALES_STAGES] ?? row.salesStage}</span>}
          </div>
        </div>

        {/* Appel */}
        <div className="rounded-lg border border-border bg-background-subtle/50 p-3">
          <div className="flex items-center gap-3">
            <span className="font-mono text-base text-foreground">{row.phone || "Pas de numéro"}</span>
            {row.phone && (
              <button
                onClick={() => dialer.call(row.phone!, row.id)}
                className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-success px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
              >
                <Phone className="size-4" />{onThisNumber ? "Rappeler" : "Appeler"}
              </button>
            )}
          </div>
          {onThisNumber && (
            <p className="mt-1.5 text-[11px] text-foreground-muted">
              {dialer.mode === "tel"
                ? live ? "Appel lancé sur ton téléphone (mode temporaire, avant Twilio)." : "Appel terminé."
                : dialer.state === "dialing" ? "Ça sonne…" : dialer.state === "in-call" ? "En ligne" : "Appel terminé."}
            </p>
          )}
          {onThisNumber && dialer.error && <p className="mt-1 text-[11px] text-danger">{dialer.error}</p>}
          {/* Commandes d'appel */}
          <div className="mt-2.5 flex gap-1.5">
            <button disabled={!dialer.controls || !live} onClick={dialer.toggleMute} title={controlsTitle} className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs text-foreground-secondary hover:bg-card disabled:opacity-40">
              {dialer.muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}{dialer.muted ? "Réactiver" : "Muet"}
            </button>
            <button disabled={!dialer.controls || !live} onClick={() => setShowPad((v) => !v)} title={controlsTitle} className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs text-foreground-secondary hover:bg-card disabled:opacity-40">
              <Grid3x3 className="size-3.5" />Clavier
            </button>
            <button disabled={!live} onClick={dialer.hangup} className="ml-auto inline-flex items-center gap-1 rounded bg-danger px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40">
              <PhoneOff className="size-3.5" />Raccrocher
            </button>
          </div>
          {showPad && dialer.controls && live && (
            <div className="mt-2 grid w-40 grid-cols-3 gap-1">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"].map((d) => (
                <button key={d} onClick={() => dialer.sendDigits(d)} className="rounded border border-border py-1 text-sm hover:bg-card">{d}</button>
              ))}
            </div>
          )}
        </div>

        {/* Résultat de l'appel */}
        <div>
          <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Résultat</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => onCall(row.id, false)}
              className={cn("rounded border px-3 py-1.5 text-xs", answer === "none" ? "border-warning/50 bg-warning-subtle font-medium text-warning" : "border-border text-foreground-secondary hover:bg-background-subtle")}
            >
              Aucune réponse
            </button>
            <button
              onClick={() => onCall(row.id, true)}
              className={cn("rounded border px-3 py-1.5 text-xs", answer === "answered" ? "border-success/50 bg-success-subtle font-medium text-success" : "border-border text-foreground-secondary hover:bg-background-subtle")}
            >
              Une réponse
            </button>
            {answer === "none" && row.phone && (
              <button
                onClick={() => dialer.call(row.phone!, row.id)}
                className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary-subtle px-3 py-1.5 text-xs font-medium text-primary hover:opacity-90"
                title="Rappeler tout de suite le même numéro"
              >
                <RotateCcw className="size-3.5" />Double dial
              </button>
            )}
            {row.callCount > 0 && <span className="text-[11px] text-foreground-muted">{row.callCount} appel{row.callCount > 1 ? "s" : ""}</span>}
          </div>
        </div>

        {/* Info + Détails */}
        <div className="grid grid-cols-1 gap-3">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Info</span>
            <select
              value={row.callInfo ?? ""}
              onChange={(e) => onInfo(row.id, (e.target.value || null) as CallInfo | null)}
              className="h-8 w-full rounded border border-border bg-input px-2 text-sm text-foreground"
            >
              <option value="">—</option>
              {(Object.keys(CALL_INFO) as CallInfo[]).map((k) => <option key={k} value={k}>{CALL_INFO[k]}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Détails</span>
            <textarea
              defaultValue={row.callDetails ?? ""}
              onChange={(e) => setDetails(e.target.value)}
              onBlur={() => { if (details.trim() !== (row.callDetails ?? "").trim()) onDetails(row.id, details); }}
              rows={3}
              maxLength={2000}
              placeholder="Ce qui a été dit, prochaine étape…"
              className="w-full resize-y rounded border border-border bg-input px-2 py-1.5 text-xs text-foreground"
            />
          </label>
        </div>

        {/* Coordonnées et signaux */}
        <div className="space-y-1 text-xs text-foreground-secondary">
          {row.email && <p className="flex items-center gap-1.5"><Mail className="size-3" />{row.email}<span className="text-foreground-muted">({row.emailStatus || "inconnu"})</span></p>}
          {p?.website && <p className="flex items-center gap-1.5"><Globe className="size-3" /><a href={p.website.startsWith("http") ? p.website : `https://${p.website}`} target="_blank" rel="noreferrer" className="text-primary hover:underline">{p.website}</a></p>}
          {p?.googleMapsUrl && <p><a href={p.googleMapsUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">Fiche Google Maps</a></p>}
          {p && (p.currentTool || p.competitorCrm || p.employeeCount) && (
            <p className="text-foreground-muted">
              {[p.competitorCrm && `CRM : ${p.competitorCrm}`, p.currentTool && `Outil : ${p.currentTool}`, p.employeeCount && `${p.employeeCount} employés`].filter(Boolean).join(" · ")}
            </p>
          )}
          {p && <p className="text-foreground-muted">Ouvertures {p.emailOpenCount} · Clics {p.emailClickCount} · Visites du site {p.siteVisitCount}</p>}
        </div>

        {/* Courriels envoyés et réponses */}
        {card && card.emails.length > 0 && (
          <div>
            <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Courriels</p>
            <ul className="space-y-1.5">
              {card.emails.map((e) => (
                <li key={e.id} className="rounded border border-border px-2 py-1.5 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="truncate text-foreground">{e.isFollowUp ? `Relance ${e.followUpIndex + 1} · ` : ""}{e.emailSubject}</span>
                    <span className="shrink-0 text-foreground-muted">{fmtDate(e.sentAt)}</span>
                  </div>
                  <div className="text-[11px] text-foreground-muted">
                    {e.campaign?.name && `${e.campaign.name} · `}{e.openCount} ouverture{e.openCount > 1 ? "s" : ""} · {e.clickCount} clic{e.clickCount > 1 ? "s" : ""}
                  </div>
                  {e.replySentiment && (
                    <div className="mt-1 text-[11px]">
                      <span className="font-medium">{SENTIMENT[e.replySentiment] ?? e.replySentiment}</span>
                      {e.replySnippet && <span className="text-foreground-secondary"> — « {e.replySnippet} »</span>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Appels précédents */}
        {card && card.calls.length > 0 && (
          <div>
            <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Appels précédents</p>
            <ul className="space-y-1 text-xs">
              {card.calls.map((c) => (
                <li key={c.id} className="flex gap-2">
                  <span className="shrink-0 text-foreground-muted">{fmtDateTime(c.createdAt)}</span>
                  <span className="text-foreground">{CALL_OUTCOMES[c.outcome as keyof typeof CALL_OUTCOMES] ?? c.outcome}</span>
                  {c.notes && <span className="truncate text-foreground-muted">— {c.notes}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Enregistrements (audio servi par LeadNova, membres connectés de l'espace seulement) */}
        {card?.prospect.id === row.id && card.recordings && card.recordings.length > 0 && (
          <div>
            <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Enregistrements</p>
            <ul className="space-y-2 text-xs">
              {card.recordings.map((r) => (
                <li key={r.id}>
                  <div className="mb-0.5 flex gap-2 text-foreground-muted">
                    <span>{fmtDateTime(r.createdAt)}</span>
                    {r.durationSec != null && <span>· {fmtDuration(r.durationSec)}</span>}
                  </div>
                  <audio controls preload="none" src={`/api/calls/recordings/${encodeURIComponent(r.id)}`} className="h-8 w-full" />
                </li>
              ))}
            </ul>
          </div>
        )}

        {p?.notes && (
          <div>
            <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Notes de la fiche</p>
            <p className="whitespace-pre-wrap text-xs text-foreground-secondary">{p.notes}</p>
          </div>
        )}
      </div>
    </div>
  );
}
