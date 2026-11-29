"use client";

import { useEffect, useState } from "react";

// Onglet « Rejetés » de la dernière découverte : chaque entreprise écartée par les filtres, avec le motif,
// et un bouton « Repêcher » qui la crée dans la liste (et dans la campagne de la découverte).

interface RejectedItem {
  id: string;
  companyName: string;
  city: string | null;
  stage: string;
  reason: string;
  rescuedAt: string | null;
  prospectId: string | null;
  website: string | null;
  phone: string | null;
  category: string | null;
  reviewCount: number | null;
  googleMapsUrl: string | null;
}

interface RejectionsData {
  jobId: string | null;
  createdAt?: string;
  total: number;
  byStage: Record<string, number>;
  items: RejectedItem[];
  stageLabels: Record<string, string>;
}

export function DiscoveryRejections({ onClose, onRescued }: { onClose: () => void; onRescued?: () => void }) {
  const [data, setData] = useState<RejectionsData | null>(null);
  const [stage, setStage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/prospects/discover/rejections")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: RejectionsData) => setData(d))
      .catch(() => setError("Impossible de charger les rejetés."));
  }, []);

  async function rescue(item: RejectedItem) {
    setBusy(item.id);
    setError("");
    try {
      const res = await fetch("/api/prospects/discover/rejections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; prospectId?: string };
      if (!res.ok) throw new Error(body.error || `Erreur ${res.status}`);
      setData((d) => d && {
        ...d,
        items: d.items.map((i) => (i.id === item.id ? { ...i, rescuedAt: new Date().toISOString(), prospectId: body.prospectId ?? null } : i)),
      });
      onRescued?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Repêchage impossible.");
    } finally {
      setBusy(null);
    }
  }

  const items = (data?.items ?? []).filter((i) => !stage || i.stage === stage);
  const label = (s: string) => data?.stageLabels[s] ?? s;

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-card border border-border rounded-lg shadow-lg max-w-5xl w-full mx-4 max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="p-5 border-b border-border flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Rejetés de la dernière découverte{data ? ` (${data.total})` : ""}
            </h2>
            <p className="text-sm text-foreground-muted mt-1">
              Entreprises trouvées sur Google Maps mais écartées par les filtres du Ciblage. Vérifie les motifs et repêche celles qui sont de bons prospects.
            </p>
          </div>
          <button onClick={onClose} className="text-foreground-muted hover:text-foreground" aria-label="Fermer">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>

        {data && data.total > 0 && (
          <div className="px-5 pt-4 flex flex-wrap gap-2">
            <button
              onClick={() => setStage("")}
              className={`px-2.5 py-1 rounded-full text-xs border ${stage === "" ? "bg-primary text-white border-primary" : "border-border text-foreground-secondary hover:bg-background-subtle"}`}
            >
              Tous ({data.total})
            </button>
            {Object.entries(data.byStage).sort((a, b) => b[1] - a[1]).map(([s, n]) => (
              <button
                key={s}
                onClick={() => setStage(s)}
                className={`px-2.5 py-1 rounded-full text-xs border ${stage === s ? "bg-primary text-white border-primary" : "border-border text-foreground-secondary hover:bg-background-subtle"}`}
              >
                {label(s)} ({n})
              </button>
            ))}
          </div>
        )}

        {error && <p className="px-5 pt-3 text-sm text-danger">{error}</p>}

        <div className="p-5 overflow-y-auto">
          {!data && !error && <p className="text-sm text-foreground-muted">Chargement…</p>}
          {data && data.total === 0 && (
            <p className="text-sm text-foreground-muted">
              {data.jobId ? "Aucune entreprise rejetée lors de la dernière découverte." : "Aucune découverte n'a encore été faite avec le nouveau moteur."}
            </p>
          )}
          {items.length > 0 && (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-foreground-muted uppercase tracking-wide border-b border-border">
                  <th className="py-2 pr-3 font-medium">Entreprise</th>
                  <th className="py-2 pr-3 font-medium">Ville</th>
                  <th className="py-2 pr-3 font-medium">Catégorie Google</th>
                  <th className="py-2 pr-3 font-medium">Motif</th>
                  <th className="py-2 font-medium text-right"></th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="border-b border-border/60 align-top">
                    <td className="py-2 pr-3">
                      {i.googleMapsUrl ? (
                        <a href={i.googleMapsUrl} target="_blank" rel="noreferrer" className="text-foreground hover:underline">{i.companyName}</a>
                      ) : (
                        <span className="text-foreground">{i.companyName}</span>
                      )}
                      {i.website && (
                        <a href={i.website} target="_blank" rel="noreferrer" className="block text-xs text-foreground-muted hover:underline truncate max-w-[16rem]">
                          {i.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
                        </a>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-foreground-secondary">{i.city || "—"}</td>
                    <td className="py-2 pr-3 text-foreground-secondary">
                      {i.category || "—"}
                      {i.reviewCount != null && <span className="block text-xs text-foreground-muted">{i.reviewCount} avis</span>}
                    </td>
                    <td className="py-2 pr-3 text-foreground-secondary">
                      <span className="block text-xs font-medium text-foreground-muted">{label(i.stage)}</span>
                      {i.reason}
                    </td>
                    <td className="py-2 text-right whitespace-nowrap">
                      {i.rescuedAt ? (
                        <span className="text-xs text-success">Repêché ✓</span>
                      ) : (
                        <button
                          onClick={() => rescue(i)}
                          disabled={busy !== null}
                          className="px-3 py-1 rounded-md text-xs font-medium border border-border text-foreground hover:bg-background-subtle disabled:opacity-50"
                        >
                          {busy === i.id ? "…" : "Repêcher"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
