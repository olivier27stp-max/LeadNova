"use client";

// Panneau de progression TOUJOURS visible (en haut à droite, sous l'en-tête, sur toutes les pages) :
// découverte et enrichissement. Monté dans le layout, il reste affiché en changeant de page.
// La découverte est suivie ici directement côté serveur (GET /api/prospects/discover) : peu importe la page
// ou l'onglet qui l'a lancée. L'enrichissement vient de EnrichmentProvider (même suivi que les pages).
// Réductible en pastille ; le choix est gardé (localStorage « leadnova.jobsDock.minimized »).

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEnrichment } from "./EnrichmentProvider";
import { computeEta } from "@/lib/eta-calculator";
import { JOBS_CHANGED_EVENT, type JobsChangedDetail } from "@/lib/jobs-events";
import { cn } from "@/lib/utils";

const RUNNING_POLL_MS = 2000;
/** Rien en cours : on vérifie quand même qu'aucune découverte n'a été lancée ailleurs */
const IDLE_POLL_MS = 10_000;
/** Bilan d'une tâche terminée affiché ce temps-là (ou jusqu'à « × ») */
const FINISHED_VISIBLE_MS = 15_000;
/** « Démarrage… » abandonné si aucune découverte n'apparaît (lancement refusé, réseau) */
const STARTING_TIMEOUT_MS = 60_000;
const MINIMIZED_KEY = "leadnova.jobsDock.minimized";
const HIDDEN_ON = ["/login", "/register", "/forgot-password", "/reset-password", "/payment"];

type DiscoveryStatus = "idle" | "running" | "done" | "cancelled" | "error";
interface DiscoveryView {
  status: DiscoveryStatus;
  jobId?: string;
  newCount: number;
  knownCount?: number;
  filteredOut: number;
  filterPhase: string;
  currentCity: string;
  startedAt: number;
  totalCities: number;
  completedCities: number;
  error?: string;
}

/** Temps restant estimé (vitesse moyenne depuis le début) ; rien tant qu'il n'y a pas de quoi estimer */
function remainingLabel(processed: number, total: number, startedAt: number): string | null {
  if (processed <= 0 || total <= 0 || processed >= total || !startedAt) return null;
  const [snapshot] = computeEta(processed, total, startedAt, null, 0);
  // « Environ 2 h restantes » → « ~2 h restantes » (place comptée dans le mini panneau)
  return Number.isFinite(snapshot.remainingSeconds) ? snapshot.remainingLabel.replace(/^Environ /, "~") : null;
}

function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n > 1 ? pluralWord : word}`;
}
const nouveaux = (n: number) => plural(n, "nouveau", "nouveaux");

// ---------- Suivi de la découverte ----------

function useDiscoveryWatch() {
  const [view, setView] = useState<DiscoveryView | null>(null);
  const [starting, setStarting] = useState(false);
  const seenRunning = useRef(new Set<string>()); // bilan affiché seulement pour une découverte vue en cours
  const closed = useRef(new Set<string>()); // bilan fermé (× ou délai) : ne revient pas
  const hideTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const startingSince = useRef(0);
  const startingSettled = useRef(false);
  const pollRef = useRef<() => void>(() => {});

  const close = useCallback((jobId?: string) => {
    if (jobId) closed.current.add(jobId);
    // Seulement ce bilan-là : une nouvelle découverte lancée entre-temps reste affichée
    setView((prev) => (prev && prev.jobId !== jobId ? prev : null));
  }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timers = hideTimers.current;

    const stopStarting = () => {
      startingSince.current = 0;
      startingSettled.current = false;
      setStarting(false);
    };

    /** Applique la réponse du serveur ; vrai si une découverte tourne */
    const apply = (data: DiscoveryView): boolean => {
      const id = data.jobId;
      if (data.status === "running" && id) {
        seenRunning.current.add(id);
        if (startingSince.current) stopStarting();
        setView(data);
        return true;
      }
      if (startingSince.current && (startingSettled.current || Date.now() - startingSince.current > STARTING_TIMEOUT_MS)) stopStarting();
      if (id && data.status !== "idle" && seenRunning.current.has(id) && !closed.current.has(id)) {
        setView(data);
        if (!timers.has(id)) timers.set(id, setTimeout(() => close(id), FINISHED_VISIBLE_MS));
        return false;
      }
      setView(null);
      return false;
    };

    const poll = async () => {
      clearTimeout(timer);
      if (inFlight) return; // la lecture en cours replanifiera la suivante
      let running = false;
      if (document.visibilityState === "visible") {
        inFlight = true;
        try {
          const res = await fetch("/api/prospects/discover");
          if (res.ok && !cancelled) running = apply(await res.json());
        } catch { /* réseau : prochaine vérification */ }
        inFlight = false;
      }
      if (!cancelled) timer = setTimeout(poll, running || startingSince.current ? RUNNING_POLL_MS : IDLE_POLL_MS);
    };
    pollRef.current = () => void poll();

    const onJobsChanged = (e: Event) => {
      const detail = (e as CustomEvent<JobsChangedDetail>).detail ?? {};
      if (detail.discoveryStarting) {
        startingSince.current = Date.now();
        startingSettled.current = false;
        setStarting(true);
      } else if (startingSince.current) {
        startingSettled.current = true; // lancement répondu : la prochaine lecture tranche
      }
      void poll();
    };
    const onVisible = () => { if (document.visibilityState === "visible") void poll(); };

    void poll();
    window.addEventListener(JOBS_CHANGED_EVENT, onJobsChanged);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      window.removeEventListener(JOBS_CHANGED_EVENT, onJobsChanged);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [close]);

  const stop = useCallback(async () => {
    try { await fetch("/api/prospects/discover", { method: "DELETE" }); } catch { /* le bouton reste « Arrêt… » */ }
    pollRef.current();
  }, []);

  return { view, starting, stop, close };
}

// ---------- Affichage ----------

type RowState = "running" | "done" | "cancelled" | "error";

function StopButton({ onStop }: { onStop: () => void | Promise<void> }) {
  const [stopping, setStopping] = useState(false);
  return (
    <button
      onClick={() => { setStopping(true); void onStop(); }}
      disabled={stopping}
      className="text-[11px] font-medium text-danger bg-danger-subtle hover:bg-danger/10 px-1.5 py-0.5 rounded transition-colors disabled:opacity-60 shrink-0"
    >
      {stopping ? "Arrêt…" : "Arrêter"}
    </button>
  );
}

function JobRow({ state, title, href, percent, detail, eta, onStop, onDismiss }: {
  state: RowState;
  title: string;
  href?: string;
  percent: number | null;
  detail: string;
  eta?: string | null;
  onStop?: () => void | Promise<void>;
  onDismiss?: () => void;
}) {
  const bar = state === "running" ? "bg-primary" : state === "done" ? "bg-success" : state === "cancelled" ? "bg-warning" : "bg-danger";
  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-2">
        {state === "running" ? (
          <span className="w-3 h-3 border-2 border-primary border-t-transparent rounded-full animate-spin shrink-0" />
        ) : (
          <span className={cn("w-2 h-2 rounded-full shrink-0", bar)} />
        )}
        {href ? (
          <Link href={href} className="text-xs font-semibold text-foreground hover:underline truncate flex-1">{title}</Link>
        ) : (
          <span className="text-xs font-semibold text-foreground truncate flex-1">{title}</span>
        )}
        {percent != null && state === "running" && <span className="text-xs font-mono font-bold text-foreground-secondary shrink-0">{percent} %</span>}
        {state === "running" && onStop && <StopButton onStop={onStop} />}
        {state !== "running" && onDismiss && (
          <button onClick={onDismiss} className="text-foreground-muted hover:text-foreground text-sm leading-none px-0.5 shrink-0" title="Fermer">×</button>
        )}
      </div>
      <div className="mt-1.5 h-1.5 rounded-full bg-background-muted overflow-hidden">
        <div
          className={cn("h-full rounded-full transition-all duration-500 ease-out", bar, percent == null && state === "running" && "animate-pulse")}
          style={{ width: `${state === "running" ? (percent ?? 15) : 100}%` }}
        />
      </div>
      <div className="mt-1 flex items-start gap-2 text-[11px] text-foreground-muted">
        <span className={cn("line-clamp-2 break-words min-w-0 flex-1", state === "error" && "text-danger")} title={detail}>{detail}</span>
        {eta && state === "running" && <span className="shrink-0">{eta}</span>}
      </div>
    </div>
  );
}

export default function GlobalJobsDock() {
  const pathname = usePathname();
  const { enrichProgress, stopEnrichment, dismiss: dismissEnrich } = useEnrichment();
  const discovery = useDiscoveryWatch();
  const [minimized, setMinimized] = useState(() => {
    if (typeof window === "undefined") return false;
    try { return localStorage.getItem(MINIMIZED_KEY) === "1"; } catch { return false; }
  });
  const toggle = (value: boolean) => {
    setMinimized(value);
    try { localStorage.setItem(MINIMIZED_KEY, value ? "1" : "0"); } catch { /* navigation privée */ }
  };

  if (HIDDEN_ON.some((p) => pathname === p || pathname.startsWith(p + "/"))) return null;

  const toProspects = pathname === "/prospects" ? undefined : "/prospects";
  const rows: { pill: string; node: React.ReactNode }[] = [];

  // Découverte
  const d = discovery.view;
  if (d) {
    const state: RowState = d.status === "running" ? "running" : d.status === "done" ? "done" : d.status === "cancelled" ? "cancelled" : "error";
    const percent = d.totalCities > 0 ? Math.round((d.completedCities / d.totalCities) * 100) : null;
    const title = state === "running" ? "Découverte en cours" : state === "done" ? "Découverte terminée" : state === "cancelled" ? "Découverte arrêtée" : "Découverte échouée";
    const detail = state === "running"
      ? [
          d.totalCities > 1 ? `Ville ${Math.min(d.completedCities + 1, d.totalCities)}/${d.totalCities}` : null,
          d.currentCity || d.filterPhase || null,
          nouveaux(d.newCount),
        ].filter(Boolean).join(" · ")
      : state === "error"
        ? d.error || "La découverte a échoué."
        : `${nouveaux(d.newCount)}${d.knownCount ? `, ${d.knownCount} déjà connus` : ""}${d.filteredOut ? `, ${d.filteredOut} rejetés` : ""}`;
    rows.push({
      pill: state === "running" ? `Découverte ${percent ?? 0} %` : title,
      node: (
        <JobRow
          key={`discovery-${d.jobId}`}
          state={state}
          title={title}
          href={toProspects}
          percent={percent}
          detail={detail}
          eta={remainingLabel(d.completedCities, d.totalCities, d.startedAt)}
          onStop={discovery.stop}
          onDismiss={() => discovery.close(d.jobId)}
        />
      ),
    });
  } else if (discovery.starting) {
    rows.push({
      pill: "Découverte : démarrage…",
      node: <JobRow key="discovery-starting" state="running" title="Découverte : démarrage…" percent={null} detail="Préparation des recherches" />,
    });
  }

  // Enrichissement
  const e = enrichProgress;
  if (e) {
    const state: RowState = e.status === "running" ? "running" : e.status === "done" ? "done" : e.status === "cancelled" ? "cancelled" : "error";
    const processed = e.enriched + e.failed + e.noData;
    const percent = e.target > 0 ? Math.round((processed / e.target) * 100) : null;
    const name = e.kind === "deep" ? "Enrichissement approfondi" : "Enrichissement";
    const title = state === "running" ? `${name} en cours` : state === "done" ? `${name} terminé` : state === "cancelled" ? `${name} arrêté` : `${name} échoué`;
    const counts = [
      e.enriched ? plural(e.enriched, "enrichi") : null,
      e.noData ? `${e.noData} sans données` : null,
      e.failed ? plural(e.failed, "échoué") : null,
    ].filter(Boolean).join(", ");
    const detail = state === "running"
      ? [`${processed}/${e.target}`, e.currentProspect || null].filter(Boolean).join(" · ")
      : counts || `${processed}/${e.target}`;
    rows.push({
      pill: state === "running" ? `Enrichissement ${percent ?? 0} %` : title,
      node: (
        <JobRow
          key={`enrich-${e.startedAt}`}
          state={state}
          title={title}
          href={e.kind === "deep" ? (pathname === "/email-verifier" ? undefined : "/email-verifier") : toProspects}
          percent={percent}
          detail={detail}
          eta={remainingLabel(processed, e.target, e.startedAt)}
          onStop={stopEnrichment}
          onDismiss={dismissEnrich}
        />
      ),
    });
  }

  if (rows.length === 0) return null;
  const anyRunning = (d?.status === "running") || discovery.starting || e?.status === "running";

  if (minimized) {
    return (
      <button
        onClick={() => toggle(false)}
        title="Afficher la progression"
        className="fixed top-14 right-4 z-40 flex items-center gap-2 rounded-full px-3 py-1.5 shadow-lg border border-border bg-card hover:bg-card-hover transition-colors max-w-[calc(100vw-2rem)]"
      >
        <span className={cn("w-2 h-2 rounded-full shrink-0", anyRunning ? "bg-primary animate-pulse" : "bg-success")} />
        <span className="text-xs font-medium text-foreground-secondary truncate">{rows.map((r) => r.pill).join(" · ")}</span>
      </button>
    );
  }

  return (
    <div className="fixed top-14 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] rounded-xl shadow-lg border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 bg-background-subtle border-b border-border">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-foreground-muted">Tâches en arrière-plan</span>
        <button onClick={() => toggle(true)} className="text-foreground-muted hover:text-foreground px-1 text-sm leading-none" title="Réduire">−</button>
      </div>
      <div className="divide-y divide-border">
        {rows.map((r) => r.node)}
      </div>
    </div>
  );
}
