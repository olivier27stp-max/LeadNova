"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Banc d'essai de la découverte : mesure réelle (Outscraper) de l'ancien plan de recherche contre le mode économique,
// sur 5 couples métier + ville. Rien n'est ajouté à la liste de prospects. Coût : environ 5–8 $ US.

interface Side {
  status: string;
  error?: string | null;
  queries?: number;
  neighbourQueries?: number;
  pagesBeyondFirst?: number;
  results?: number;
  cost?: number;
  found?: number;
  kept?: number;
  keptInCity?: number;
  groundTruth?: { inCity: { expected: number; found: number }; within30km: { expected: number; found: number }; missing: string[] };
}
interface PairRow { label: string; city: string; addedTerms: string[]; expected: string | null; before: string | null; avant: Side; apres: Side }
interface Progress {
  status: "idle" | "running" | "done" | "error" | "cancelled";
  currentCity?: string;
  filterPhase?: string;
  totalCities?: number;
  completedCities?: number;
  error?: string;
  startedAt?: number;
  result?: { pairs?: PairRow[]; totalCost?: number; finishedAt?: string };
}

const money = (n?: number) => `${(n ?? 0).toFixed(2)} $`;

export function DiscoveryBenchmark() {
  const [p, setP] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/prospects/discover/benchmark");
      if (!r.ok) return;
      const data = (await r.json()) as Progress;
      setP(data);
      if (data.status !== "running" && timer.current) {
        clearInterval(timer.current);
        timer.current = undefined;
      }
    } catch { /* nouvel essai au prochain tour */ }
  }, []);

  const poll = useCallback(() => {
    if (timer.current) return;
    timer.current = setInterval(load, 4000);
  }, [load]);

  useEffect(() => {
    load().then(() => undefined);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [load]);

  useEffect(() => {
    if (p?.status === "running") poll();
  }, [p?.status, poll]);

  async function start() {
    if (!confirm("Lancer le banc d'essai ? Il fait de vraies recherches Google Maps (Outscraper), environ 5–8 $ US, et n'ajoute rien à ta liste de prospects. Durée : 10–20 minutes.")) return;
    setBusy(true);
    try {
      const r = await fetch("/api/prospects/discover/benchmark", { method: "POST" });
      const body = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) alert(body.error || `Erreur ${r.status}`);
      await load();
      poll();
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    await fetch("/api/prospects/discover/benchmark", { method: "DELETE" }).catch(() => undefined);
    await load();
  }

  const running = p?.status === "running";
  const pairs = p?.result?.pairs ?? [];

  return (
    <div>
      <p className="text-sm font-medium text-foreground-secondary mb-1">Banc d&apos;essai de la découverte</p>
      <p className="text-xs text-muted mb-3">
        Mesure réelle de l&apos;ancienne méthode de recherche contre la nouvelle (mode économique) sur 5 couples métier + ville, dont toiture à Drummondville comparée à la liste de référence (licences RBQ + annuaires). Rien n&apos;est ajouté à ta liste. Coût : environ 5–8 $ US de recherches Outscraper.
      </p>
      <div className="flex items-center gap-3 mb-3">
        <button
          type="button"
          onClick={start}
          disabled={busy || running}
          className="border border-border bg-card text-foreground-secondary px-3 py-1.5 rounded-md text-sm hover:bg-card-hover disabled:opacity-50"
        >
          {running ? "Banc d'essai en cours…" : "Lancer le banc d'essai"}
        </button>
        {running && (
          <>
            <span className="text-xs text-muted">
              {p?.completedCities ?? 0}/{p?.totalCities ?? 0} mesures — {p?.currentCity}{p?.filterPhase ? ` · ${p.filterPhase}` : ""}
            </span>
            <button type="button" onClick={stop} className="text-xs text-foreground-secondary underline">Arrêter</button>
          </>
        )}
        {p?.status === "error" && <span className="text-xs text-danger">{p.error}</span>}
      </div>

      {pairs.length > 0 && !running && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-muted border-b border-border">
                <th className="py-1.5 pr-3 font-medium">Métier + ville</th>
                <th className="py-1.5 pr-3 font-medium">Attendu</th>
                <th className="py-1.5 pr-3 font-medium">Gardés avant → après</th>
                <th className="py-1.5 pr-3 font-medium">Sous la ville</th>
                <th className="py-1.5 pr-3 font-medium">Liste de référence</th>
                <th className="py-1.5 pr-3 font-medium">Recherches</th>
                <th className="py-1.5 font-medium">Coût après</th>
              </tr>
            </thead>
            <tbody>
              {pairs.map((r) => (
                <tr key={r.label} className="border-b border-border/60 align-top">
                  <td className="py-1.5 pr-3 text-foreground">
                    {r.label}
                    {r.addedTerms.length > 0 && <span className="block text-muted">+ {r.addedTerms.join(", ")}</span>}
                  </td>
                  <td className="py-1.5 pr-3 text-foreground-secondary">{r.expected ?? "—"}</td>
                  <td className="py-1.5 pr-3 text-foreground">
                    {r.avant.kept ?? "—"} → <strong>{r.apres.kept ?? "—"}</strong>
                    <span className="block text-muted">sur {r.avant.found ?? 0} → {r.apres.found ?? 0} entreprises reçues</span>
                  </td>
                  <td className="py-1.5 pr-3 text-foreground">{r.avant.keptInCity ?? "—"} → <strong>{r.apres.keptInCity ?? "—"}</strong></td>
                  <td className="py-1.5 pr-3 text-foreground">
                    {r.apres.groundTruth ? (
                      <>
                        ville : {r.avant.groundTruth?.inCity.found ?? 0} → <strong>{r.apres.groundTruth.inCity.found}</strong> / {r.apres.groundTruth.inCity.expected}
                        <span className="block">30 km : {r.avant.groundTruth?.within30km.found ?? 0} → <strong>{r.apres.groundTruth.within30km.found}</strong> / {r.apres.groundTruth.within30km.expected}</span>
                      </>
                    ) : "—"}
                  </td>
                  <td className="py-1.5 pr-3 text-foreground-secondary">
                    {r.avant.queries ?? 0} → {r.apres.queries ?? 0}
                    {(r.apres.neighbourQueries ?? 0) > 0 && <span className="block text-muted">dont {r.apres.neighbourQueries} voisines</span>}
                  </td>
                  <td className="py-1.5 text-foreground-secondary">{money(r.apres.cost)}<span className="block text-muted">{r.apres.results ?? 0} résultats</span></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-muted mt-2">
            Coût total du banc d&apos;essai : {money(p?.result?.totalCost)} US. « Avant » réutilise les pages déjà reçues par « après » (mêmes réponses de Google, sans frais).
          </p>
        </div>
      )}
    </div>
  );
}
