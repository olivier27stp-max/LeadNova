"use client";

// Interrupteurs « Enregistrer les appels » et « Annoncer l'enregistrement » (barre de la page Appels).
// Visibles seulement avec le dialer Twilio ; modifiables par les administrateurs de l'espace de travail.
import { useEffect, useState } from "react";
import { Mic } from "lucide-react";

interface CallSettings { recording: boolean; recordingNotice: boolean; canEdit: boolean }

export function RecordingSettings({ onError }: { onError: (message: string) => void }) {
  const [s, setS] = useState<CallSettings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch("/api/calls/settings")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d) setS(d); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  if (!s) return null;
  const save = async (patch: Partial<Pick<CallSettings, "recording" | "recordingNotice">>) => {
    const before = s;
    setS({ ...s, ...patch });
    setSaving(true);
    try {
      const res = await fetch("/api/calls/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      if (!res.ok) throw new Error();
      const d = await res.json();
      setS((cur) => (cur ? { ...cur, ...d } : cur));
    } catch {
      setS(before);
      onError("Réglage d'enregistrement non sauvegardé");
    } finally {
      setSaving(false);
    }
  };
  const disabled = !s.canEdit || saving;
  const title = s.canEdit ? undefined : "Réservé aux administrateurs";

  return (
    <>
      <label className="flex items-center gap-1.5 text-xs text-foreground-secondary cursor-pointer" title={title}>
        <input type="checkbox" checked={s.recording} disabled={disabled} onChange={(e) => save({ recording: e.target.checked })} className="accent-primary" />
        <Mic className="size-3.5" />Enregistrer les appels
      </label>
      {s.recording && (
        <label className="flex items-center gap-1.5 text-xs text-foreground-secondary cursor-pointer" title={title ?? "« Cet appel peut être enregistré. » est dit au prospect quand il décroche"}>
          <input type="checkbox" checked={s.recordingNotice} disabled={disabled} onChange={(e) => save({ recordingNotice: e.target.checked })} className="accent-primary" />
          Annoncer l&apos;enregistrement
        </label>
      )}
    </>
  );
}
