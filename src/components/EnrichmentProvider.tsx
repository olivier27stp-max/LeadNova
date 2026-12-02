"use client";

import { createContext, useContext, useEffect, useRef, useState, useCallback } from "react";
import { JOBS_CHANGED_EVENT } from "@/lib/jobs-events";

// ---------- Types ----------
export interface EnrichProgressData {
  status: string;
  target: number;
  enriched: number;
  failed: number;
  noData: number;
  currentProspect: string;
  startedAt: number;
  /** enrich = enrichissement normal, deep = enrichissement approfondi (Vérificateur de courriels) */
  kind?: "enrich" | "deep";
}

interface EnrichmentContextValue {
  enrichProgress: EnrichProgressData | null;
  isRunning: boolean;
  /** Start polling (called after triggering enrichment) */
  startPolling: () => void;
  /** Stop the current enrichment job */
  stopEnrichment: () => Promise<void>;
  /** Dismiss the progress bar */
  dismiss: () => void;
  /** Set initial progress optimistically when starting a job */
  setOptimisticProgress: (progress: EnrichProgressData) => void;
}

const EnrichmentContext = createContext<EnrichmentContextValue | null>(null);

export function useEnrichment() {
  const ctx = useContext(EnrichmentContext);
  if (!ctx) throw new Error("useEnrichment must be used within EnrichmentProvider");
  return ctx;
}

// ---------- Provider ----------
const POLL_INTERVAL = 2000;
/** Sans suivi actif : on vérifie quand même qu'aucun enrichissement n'a été lancé ailleurs (autre onglet, autre page) */
const WATCH_INTERVAL = 10_000;

export default function EnrichmentProvider({ children }: { children: React.ReactNode }) {
  const [enrichProgress, setEnrichProgress] = useState<EnrichProgressData | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const stopPolling = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = undefined;
    }
  }, []);

  const startPolling = useCallback(() => {
    stopPolling();
    // Nouvel enrichissement moins de 8 s après le précédent : ne pas effacer sa progression
    clearTimeout(dismissTimerRef.current);
    intervalRef.current = setInterval(async () => {
      try {
        const res = await fetch("/api/prospects/enrich");
        if (!res.ok) return;
        const data = await res.json();

        if (data.status === "running") {
          setEnrichProgress({
            status: "running",
            target: data.target || 0,
            enriched: data.enriched || 0,
            failed: data.failed || 0,
            noData: data.noData || 0,
            currentProspect: data.currentProspect || "",
            startedAt: data.startedAt || Date.now(),
            kind: data.kind,
          });
        } else if (data.status === "done" || data.status === "cancelled" || data.status === "error") {
          setEnrichProgress({
            status: data.status,
            target: data.target || 0,
            enriched: data.enriched || 0,
            failed: data.failed || 0,
            noData: data.noData || 0,
            currentProspect: "",
            startedAt: data.startedAt || Date.now(),
            kind: data.kind,
          });
          stopPolling();
          // Bilan affiché 15 s (même durée que celui de la découverte dans le panneau de progression)
          dismissTimerRef.current = setTimeout(() => setEnrichProgress(null), 15_000);
        } else if (data.status === "idle") {
          stopPolling();
          setEnrichProgress(null);
        }
      } catch {
        // ignore polling errors
      }
    }, POLL_INTERVAL);
  }, [stopPolling]);

  const stopEnrichment = useCallback(async () => {
    try {
      await fetch("/api/prospects/enrich", { method: "DELETE" });
    } catch {
      // ignore
    }
  }, []);

  const dismiss = useCallback(() => {
    setEnrichProgress(null);
    stopPolling();
    if (dismissTimerRef.current) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = undefined;
    }
  }, [stopPolling]);

  const setOptimisticProgress = useCallback((progress: EnrichProgressData) => {
    setEnrichProgress(progress);
  }, []);

  // Un enrichissement tourne déjà (lancé avant d'arriver, dans un autre onglet ou sur une autre page) :
  // vérifié à l'arrivée, puis toutes les 10 s tant qu'aucun suivi n'est actif, au retour sur l'onglet
  // et dès qu'une page signale un changement. Le panneau de progression ne le rate donc jamais.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      if (intervalRef.current || document.visibilityState !== "visible") return; // déjà suivi / onglet caché
      try {
        const res = await fetch("/api/prospects/enrich");
        const data = res.ok ? await res.json() : null;
        if (cancelled || intervalRef.current || data?.status !== "running") return;
        setEnrichProgress({
          status: "running",
          target: data.target || 0,
          enriched: data.enriched || 0,
          failed: data.failed || 0,
          noData: data.noData || 0,
          currentProspect: data.currentProspect || "",
          startedAt: data.startedAt || Date.now(),
          kind: data.kind,
        });
        startPolling();
      } catch { /* réseau : prochaine vérification */ }
    };
    void check();
    const watch = setInterval(check, WATCH_INTERVAL);
    const onVisible = () => { if (document.visibilityState === "visible") void check(); };
    window.addEventListener(JOBS_CHANGED_EVENT, check);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(watch);
      window.removeEventListener(JOBS_CHANGED_EVENT, check);
      document.removeEventListener("visibilitychange", onVisible);
      stopPolling();
    };
  }, [startPolling, stopPolling]);

  const isRunning = enrichProgress?.status === "running";

  return (
    <EnrichmentContext.Provider value={{ enrichProgress, isRunning, startPolling, stopEnrichment, dismiss, setOptimisticProgress }}>
      {children}
    </EnrichmentContext.Provider>
  );
}
