"use client";

// Colonne « Enregistrement » de la page Appels : ▶ écoute le dernier enregistrement du prospect, sans ouvrir la fiche.
// Un seul lecteur pour toute la page : lancer un autre enregistrement arrête le précédent.
import { useState, useSyncExternalStore } from "react";
import { Pause, Play } from "lucide-react";
import { cn } from "@/lib/utils";

let audio: HTMLAudioElement | null = null;
let playingId: string | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};

function player(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = "none";
    const stopped = () => { if (audio?.paused) { playingId = null; emit(); } };
    audio.addEventListener("pause", stopped);
    audio.addEventListener("ended", stopped);
  }
  return audio;
}

/** Arrête la lecture (sortie de la page Appels). */
export function stopRecordingAudio() {
  audio?.pause();
  playingId = null;
  emit();
}

export const fmtRecordingDuration = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function RecordingPlay({ id, sec, count, onMore }: { id: string; sec: number | null; count: number; onMore: () => void }) {
  const playing = useSyncExternalStore(subscribe, () => playingId === id, () => false);
  const [failed, setFailed] = useState(false);

  const toggle = () => {
    const a = player();
    if (playingId === id) { a.pause(); return; }
    a.pause();
    a.src = `/api/calls/recordings/${encodeURIComponent(id)}`;
    playingId = id;
    setFailed(false);
    emit();
    a.play().catch((e: unknown) => {
      if ((e as { name?: string } | null)?.name === "AbortError" || playingId !== id) return; // autre enregistrement lancé entre-temps
      playingId = null;
      setFailed(true);
      emit();
    });
  };

  return (
    <div className="flex items-center gap-1.5 whitespace-nowrap">
      <button
        type="button"
        onClick={toggle}
        title={failed ? "Audio indisponible — réessayer" : playing ? "Pause" : "Écouter le dernier appel enregistré"}
        className={cn(
          "inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] tabular-nums transition-colors",
          failed ? "border-danger/50 text-danger" : playing ? "border-primary/50 bg-primary-subtle text-primary" : "border-border text-foreground-secondary hover:bg-background-subtle"
        )}
      >
        {playing ? <Pause className="size-3" /> : <Play className="size-3" />}
        {failed ? "Indisponible" : sec != null ? fmtRecordingDuration(sec) : "Écouter"}
      </button>
      {count > 1 && (
        <button type="button" onClick={onMore} className="text-[10px] text-foreground-muted hover:underline" title="Voir tous les enregistrements dans la fiche">
          +{count - 1}
        </button>
      )}
    </div>
  );
}
