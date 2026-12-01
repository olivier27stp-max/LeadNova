"use client";

// Fiche d'appel (large, deux colonnes) : s'ouvre quand on clique 📞 (ou sur l'entreprise).
// À gauche, l'appel : commandes (muet / réactiver, touche M ; clavier ; raccrocher), résultat (aucune réponse →
// « Double dial »), statut d'appel (Follow up → relance dans N jours), détails, enregistrements.
// À droite, la même fiche que la page Prospects : coordonnées, propriétaire, immatriculation, score, chance de
// conversion, signaux, engagement, journal d'appel, étape du pipeline, historique, courriels, notes.
// Flèches (ou ← / → au clavier) pour passer d'une fiche à l'autre ; Échap pour fermer.
import { useEffect, useState } from "react";
import {
  ChevronLeft, ChevronRight, X, Star, Phone, PhoneOff, MicOff, Mic, Grid3x3, RotateCcw, MapPin,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { CALL_INFO, CONNECTED_OUTCOMES, FOLLOW_UP_DELAYS, NO_ANSWER_OUTCOMES, daysUntil, followUpBadge, type CallInfo } from "@/lib/call-options";
import { SALES_STAGES } from "@/lib/sales-stages";
import ProspectInsights, { type InsightsProspect } from "@/components/prospects/ProspectInsights";
import { useTranslation } from "@/components/LanguageProvider";
import type { Dialer } from "./dialer";
import type { CallRow } from "./CallsTable";

/** Couleur de la relance : à venir, aujourd'hui, en retard (fiche et ligne du tableau) */
export const FOLLOW_UP_TONE = {
  future: "bg-primary-subtle text-primary",
  today: "bg-warning-subtle text-warning",
  late: "bg-danger-subtle text-danger",
} as const;

type CardProspect = InsightsProspect & {
  id: string; companyName: string; industry: string | null; city: string | null; address: string | null; phone: string | null;
  email: string | null; emailStatus: string | null; emailGuessed: boolean; website: string | null; linkedinUrl: string | null; googleMapsUrl: string | null;
  ownerName: string | null; ownerRole: string | null; ownerConfidence: string | null; ownerEvidence: string | null; ownerSourceUrl: string | null;
  registrationYear: number | null; registrationSource: string | null; registrationConfidence: string | null;
  registrationEvidence: string | null; registrationUrl: string | null;
  notes: string | null; competitorCrm: string | null; leadScore: number | null; reviewCount: number | null; status: string;
  lastCallOutcome: string | null; lastCallAt: string | null;
  conversion?: { score: number; reasons: string[] };
};

interface Card {
  prospect: CardProspect;
  emails: Array<{
    id: string; sentAt: string; emailSubject: string; isFollowUp: boolean; followUpIndex: number; openCount: number; clickCount: number;
    repliedAt: string | null; replySentiment: string | null; replySnippet: string | null; campaign: { name: string } | null;
  }>;
  calls: Array<{ id: string; createdAt: string; outcome: string; whoAnswered: string | null; notes: string | null }>;
  callCount?: number;
  campaigns?: Array<{ id: string; name: string; number: number }>;
  recordings?: Array<{ id: string; createdAt: string; durationSec: number | null }>;
}

/** Ce que la ligne du tableau reprend de la fiche relue */
export interface CardSync {
  recordings: Array<{ id: string; durationSec: number | null }>;
  callbackAt: string | null; salesStage: string | null; lastCallOutcome: string | null; lastCallAt: string | null; callCount: number;
}

const SENTIMENT: Record<string, string> = {
  positive: "🟢 Positive", neutral: "💬 Neutre", negative: "🔴 Négative", out_of_office: "🏖️ Absent", unsubscribe: "🔕 Désabonnement", bounce: "↩️ Rebond",
};
const REGISTRATION_SOURCE: Record<string, string> = {
  registre: "Registre des entreprises du Québec", site: "Site de l'entreprise", web: "Source web", domaine: "Indice seulement : création du nom de domaine",
};
/** Statut d'appel choisi dans la fiche */
const INFO_ACTIVE: Record<CallInfo, string> = {
  FOLLOW_UP: "border-primary bg-primary text-white",
  DEMO_BOOKED: "border-success bg-success text-white",
  NOT_INTERESTED: "border-danger bg-danger text-white",
  CLOSED: "border-success bg-success text-white",
};
const fmtDate = (d: string) => new Date(d).toLocaleDateString("fr-CA", { day: "numeric", month: "short" });
const fmtDuration = (s: number) => `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
const fmtDateTime = (d: string) => new Date(d).toLocaleString("fr-CA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const Label = ({ children }: { children: React.ReactNode }) => (
  <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-foreground-muted">{children}</p>
);
function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "col-span-2" : undefined}>
      <p className="text-xs uppercase text-foreground-muted">{label}</p>
      <div className="text-sm text-foreground">{children}</div>
    </div>
  );
}
const link = (url: string) => (url.startsWith("http") ? url : `https://${url}`);

export function CallPanel({
  row, position, total, dialer, today, onPrev, onNext, onClose, onCall, onInfo, onFollowUp, onDetails, onFavorite, onCardSync, reloadKey,
}: {
  row: CallRow; position: number; total: number; dialer: Dialer;
  /** Minuit local du jour (relances recalculées chaque jour) */
  today: number;
  onPrev: () => void; onNext: () => void; onClose: () => void;
  onCall: (id: string, answered: boolean) => void;
  onInfo: (id: string, info: CallInfo | null) => void;
  /** Relance du « Follow up » : dans N jours (null = retirée) */
  onFollowUp: (id: string, days: number | null) => void;
  onDetails: (id: string, text: string) => void;
  onFavorite: (id: string) => void;
  /** Fiche relue : la ligne du tableau suit (enregistrements, relance, étape, dernier appel) */
  onCardSync?: (id: string, sync: CardSync) => void;
  reloadKey: number;
}) {
  const { t } = useTranslation();
  const [card, setCard] = useState<Card | null>(null);
  const [details, setDetails] = useState(row.callDetails ?? "");
  const [showPad, setShowPad] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [customDays, setCustomDays] = useState("");

  // Fiche complète (même fiche que la page Prospects + courriels, appels, enregistrements)
  useEffect(() => {
    let alive = true;
    fetch(`/api/calls/prospect?id=${encodeURIComponent(row.id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((c: Card | null) => {
        if (!alive) return;
        setCard(c);
        if (c?.prospect) {
          onCardSync?.(row.id, {
            recordings: c.recordings ?? [],
            callbackAt: c.prospect.callbackAt ?? null,
            salesStage: c.prospect.salesStage ?? null,
            lastCallOutcome: c.prospect.lastCallOutcome ?? null,
            lastCallAt: c.prospect.lastCallAt ?? null,
            callCount: c.callCount ?? row.callCount,
          });
        }
      })
      .catch(() => {});
    return () => { alive = false; };
    // row.callCount : valeur de secours seulement, pas une raison de relire
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.id, reloadKey, refresh, onCardSync]);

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

  // Touche M : couper / réactiver le micro pendant l'appel (pas pendant la saisie)
  const canMute = dialer.controls && live;
  const { toggleMute } = dialer;
  useEffect(() => {
    if (!canMute) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "m" || e.key === "M") { e.preventDefault(); toggleMute(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canMute, toggleMute]);
  const controlsTitle = dialer.controls ? undefined : "Disponible avec le dialer Twilio (appel dans le navigateur)";

  const followUp = row.callInfo === "FOLLOW_UP" && row.callbackAt ? followUpBadge(daysUntil(row.callbackAt, new Date(today))) : null;
  const saveCustomDays = () => {
    const d = Number(customDays);
    if (customDays !== "" && Number.isInteger(d) && d >= 0 && d <= 365) { onFollowUp(row.id, d); setCustomDays(""); }
  };

  return (
    <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[1120px] flex-col border-l border-border bg-card shadow-2xl">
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
        <div className="ml-2 min-w-0">
          <h2 className="truncate text-base font-semibold leading-tight text-foreground">{row.companyName}</h2>
        </div>
        <button onClick={onClose} className="ml-auto rounded p-1.5 text-foreground-secondary hover:bg-background-subtle" title="Fermer (Échap)">
          <X className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto lg:grid lg:grid-cols-[420px_minmax(0,1fr)] lg:overflow-hidden">
        {/* ── Colonne de gauche : l'appel ── */}
        <div className="space-y-4 p-4 lg:overflow-y-auto lg:border-r lg:border-border">
          {/* Identité */}
          <div>
            {(row.ownerName || p?.ownerRole) && (
              <p className="text-sm text-foreground-secondary">{row.ownerName}{p?.ownerRole ? ` · ${p.ownerRole}` : ""}</p>
            )}
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-foreground-muted">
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
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                disabled={!canMute}
                onClick={dialer.toggleMute}
                title={controlsTitle ?? (dialer.muted ? "Réactiver le micro (M)" : "Couper le micro (M)")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-40",
                  dialer.muted && live ? "border-danger bg-danger text-white hover:opacity-90" : "border-border text-foreground hover:bg-card"
                )}
              >
                {dialer.muted && live ? <MicOff className="size-4" /> : <Mic className="size-4" />}
                {dialer.muted && live ? "Réactiver le micro" : "Muet"}
                <kbd className="ml-0.5 rounded border border-current/30 px-1 text-[10px] font-normal opacity-70">M</kbd>
              </button>
              <button disabled={!canMute} onClick={() => setShowPad((v) => !v)} title={controlsTitle} className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-sm text-foreground-secondary hover:bg-card disabled:opacity-40">
                <Grid3x3 className="size-4" />Clavier
              </button>
              <button disabled={!live} onClick={dialer.hangup} className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-danger px-3 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-40">
                <PhoneOff className="size-4" />Raccrocher
              </button>
            </div>
            {dialer.muted && live && (
              <p className="mt-2 rounded bg-danger-subtle px-2 py-1 text-xs font-medium text-danger">🔇 Micro coupé : le prospect ne t&apos;entend pas.</p>
            )}
            {showPad && canMute && (
              <div className="mt-2 grid w-40 grid-cols-3 gap-1">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"].map((d) => (
                  <button key={d} onClick={() => dialer.sendDigits(d)} className="rounded border border-border py-1 text-sm hover:bg-card">{d}</button>
                ))}
              </div>
            )}
          </div>

          {/* Résultat de l'appel */}
          <div>
            <Label>Résultat</Label>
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

          {/* Statut d'appel (colonne « Info ») + relance du Follow up */}
          <div>
            <Label>Statut d&apos;appel</Label>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(CALL_INFO) as CallInfo[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => onInfo(row.id, row.callInfo === k ? null : k)}
                  title={row.callInfo === k ? "Cliquer pour retirer le statut" : undefined}
                  className={cn(
                    "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                    row.callInfo === k ? INFO_ACTIVE[k] : "border-border text-foreground-secondary hover:bg-background-subtle"
                  )}
                >
                  {CALL_INFO[k]}
                </button>
              ))}
            </div>
            {row.callInfo === "FOLLOW_UP" && (
              <div className="mt-2 space-y-2 rounded-md border border-primary/30 bg-primary-subtle/30 p-2.5">
                <p className="text-xs font-medium text-foreground">Relancer dans :</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {FOLLOW_UP_DELAYS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => onFollowUp(row.id, d)}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-xs",
                        row.callbackAt && daysUntil(row.callbackAt, new Date(today)) === d ? "border-primary bg-primary text-white" : "border-border bg-card text-foreground-secondary hover:bg-background-subtle"
                      )}
                    >
                      {d} jour{d > 1 ? "s" : ""}
                    </button>
                  ))}
                  <input
                    type="number" min={0} max={365} value={customDays}
                    onChange={(e) => setCustomDays(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") saveCustomDays(); }}
                    placeholder="Autre"
                    aria-label="Nombre de jours"
                    className="h-7 w-16 rounded border border-border bg-input px-1.5 text-xs text-foreground"
                  />
                  <button type="button" onClick={saveCustomDays} disabled={customDays === ""} className="rounded border border-border bg-card px-2 py-1 text-xs text-foreground-secondary hover:bg-background-subtle disabled:opacity-40">
                    OK
                  </button>
                </div>
                {followUp && row.callbackAt ? (
                  <div className="flex items-center gap-2">
                    <span className={cn("rounded px-2 py-0.5 text-xs font-medium", FOLLOW_UP_TONE[followUp.tone])}>⏱ {followUp.label}</span>
                    <span className="text-[11px] text-foreground-muted">
                      {new Date(row.callbackAt).toLocaleDateString("fr-CA", { weekday: "long", day: "numeric", month: "long" })}
                    </span>
                    <button type="button" onClick={() => onFollowUp(row.id, null)} className="ml-auto text-[11px] text-foreground-muted hover:text-danger hover:underline">
                      Retirer
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-foreground-muted">Choisis un délai : les jours restants s&apos;affichent sur la ligne du prospect.</p>
                )}
              </div>
            )}
          </div>

          {/* Détails */}
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-foreground-muted">Détails</span>
            <textarea
              defaultValue={row.callDetails ?? ""}
              onChange={(e) => setDetails(e.target.value)}
              onBlur={() => { if (details.trim() !== (row.callDetails ?? "").trim()) onDetails(row.id, details); }}
              rows={4}
              maxLength={2000}
              placeholder="Ce qui a été dit, prochaine étape…"
              className="w-full resize-y rounded border border-border bg-input px-2 py-1.5 text-xs text-foreground"
            />
          </label>

          {/* Enregistrements (audio servi par LeadNova, membres connectés de l'espace seulement) */}
          {card?.prospect.id === row.id && card.recordings && card.recordings.length > 0 && (
            <div>
              <Label>Enregistrements</Label>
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
        </div>

        {/* ── Colonne de droite : la fiche du prospect (comme la page Prospects) ── */}
        <div className="space-y-4 p-4 lg:overflow-y-auto">
          {!p ? (
            <div className="space-y-2 animate-pulse">
              <div className="h-4 w-48 rounded bg-background-muted" />
              <div className="h-4 w-64 rounded bg-background-subtle" />
              <div className="h-24 rounded bg-background-subtle" />
            </div>
          ) : (
            <>
              {/* Propriétaire et immatriculation */}
              {(p.ownerName || p.registrationYear) && (
                <div className="space-y-2 text-sm">
                  {p.ownerName && (
                    <div>
                      <p className="text-foreground">
                        <span className="text-success">●</span> {p.ownerName}
                        {p.ownerRole && <span className="text-foreground-muted"> · {p.ownerRole}</span>}
                        {p.ownerConfidence && <span className="text-xs text-foreground-muted"> (confiance {p.ownerConfidence === "high" ? "élevée" : "moyenne"})</span>}
                      </p>
                      {p.ownerEvidence && (
                        <p className="mt-0.5 text-xs italic text-foreground-muted">
                          « {p.ownerEvidence} »
                          {p.ownerSourceUrl && <> — <a href={p.ownerSourceUrl} target="_blank" rel="noopener noreferrer" className="not-italic text-primary hover:underline">source</a></>}
                        </p>
                      )}
                    </div>
                  )}
                  {p.registrationYear && (
                    <div>
                      <p className="text-foreground">
                        Immatriculée en {p.registrationYear}
                        <span className="text-foreground-muted"> · {new Date().getFullYear() - p.registrationYear} an(s)</span>
                        <span className="text-xs text-foreground-muted"> — {REGISTRATION_SOURCE[p.registrationSource ?? ""] ?? "source"}
                          {p.registrationConfidence && p.registrationSource !== "domaine" && ` (confiance ${p.registrationConfidence === "high" ? "élevée" : "moyenne"})`}
                        </span>
                      </p>
                      {p.registrationEvidence && (
                        <p className="mt-0.5 text-xs italic text-foreground-muted">
                          « {p.registrationEvidence} »
                          {p.registrationUrl && <> — <a href={p.registrationUrl} target="_blank" rel="noopener noreferrer" className="not-italic text-primary hover:underline">source</a></>}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Coordonnées et profil */}
              <div className="grid grid-cols-2 gap-4">
                <Field label="Courriel">
                  {p.email || "—"}
                  {p.email && <span className="text-xs text-foreground-muted"> ({p.emailStatus || "inconnu"}{p.emailGuessed ? ", deviné" : ""})</span>}
                </Field>
                <Field label="Téléphone">{p.phone || "—"}</Field>
                <Field label="Site web">
                  {p.website ? <a href={link(p.website)} target="_blank" rel="noopener noreferrer" className="break-all text-primary hover:underline">{p.website}</a> : "—"}
                </Field>
                <Field label="LinkedIn">
                  {p.linkedinUrl ? <a href={p.linkedinUrl} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Voir profil</a> : "—"}
                </Field>
                <Field label="Score"><span className="font-mono font-semibold tabular-nums">{p.leadScore ?? "—"}</span></Field>
                <Field label="Avis">
                  {p.reviewCount != null ? <span className="font-mono font-semibold tabular-nums">{p.reviewCount}</span> : "—"}
                  {p.googleMapsUrl && <> · <a href={p.googleMapsUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-primary hover:underline">Google Maps</a></>}
                </Field>
                {p.conversion && (
                  <Field label="Chance de conversion" wide>
                    <span className="flex items-center gap-2">
                      <span className={cn(
                        "inline-block rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums",
                        p.conversion.score >= 7 ? "bg-success-subtle text-success" : p.conversion.score >= 4 ? "bg-warning-subtle text-warning" : "bg-background-muted text-foreground-muted"
                      )}>
                        {p.conversion.score}/10
                      </span>
                      <span className="text-xs text-foreground-muted">{p.conversion.reasons.join(" · ") || "Peu de signaux"}</span>
                    </span>
                  </Field>
                )}
                <Field label="Statut">{t("status", p.status as "NEW") || p.status}</Field>
                <Field label="Industrie">{p.industry || "—"}</Field>
                <Field label="Adresse" wide>{p.address || p.city || "—"}</Field>
                <Field label={card?.campaigns && card.campaigns.length > 1 ? "Campagnes" : "Campagne"}>
                  {card?.campaigns?.length ? card.campaigns.map((c) => `#${c.number} ${c.name}`).join(", ") : "—"}
                </Field>
                {(p.competitorCrm || p.currentTool || p.employeeCount) && (
                  <Field label="CRM / outil / employés">
                    {[p.competitorCrm && `CRM : ${p.competitorCrm}`, p.currentTool && `Outil : ${p.currentTool}`, p.employeeCount && `${p.employeeCount} employés`].filter(Boolean).join(" · ")}
                  </Field>
                )}
              </div>

              {/* Signaux, engagement, journal d'appel, étape du pipeline, historique (même bloc que la page Prospects) */}
              <ProspectInsights key={p.id} prospect={p} onChanged={() => setRefresh((n) => n + 1)} />

              {/* Courriels envoyés et réponses */}
              {card && card.emails.length > 0 && (
                <div>
                  <Label>Courriels</Label>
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

              {p.notes && (
                <div>
                  <Label>Notes de la fiche</Label>
                  <p className="whitespace-pre-wrap text-xs text-foreground-secondary">{p.notes}</p>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
