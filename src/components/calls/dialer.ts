"use client";

// Dialer de la page Appels.
// Mode « twilio » : appel dans le navigateur (Twilio Voice SDK) dès que /api/twilio/token répond, afficheur = TWILIO_PHONE_NUMBER.
// Mode « tel » (repli si Twilio n'est pas configuré) : le numéro s'ouvre sur ton téléphone / FaceTime via tel:.
// Même interface dans les deux modes : call / hangup / mute / sendDigits.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Call, Device } from "@twilio/voice-sdk";
import { toE164 } from "@/lib/phone";

export type CallState = "idle" | "dialing" | "in-call" | "ended";

export interface Dialer {
  mode: "tel" | "twilio";
  /** Commandes d'appel (muet, clavier, raccrocher) réellement actives : seulement avec Twilio */
  controls: boolean;
  state: CallState;
  number: string | null;
  muted: boolean;
  /** Dernière erreur d'appel (micro refusé, numéro invalide…) */
  error: string | null;
  /** prospectId : rattache l'appel au prospect (enregistrement de l'appel, si activé) */
  call: (number: string, prospectId?: string) => void;
  hangup: () => void;
  toggleMute: () => void;
  sendDigits: (d: string) => void;
}

export const telHref = (n: string) => `tel:${n.replace(/[^\d+]/g, "")}`;

const TOKEN_REUSE_MS = 50 * 60 * 1000; // jeton valide 1 h

function callErrorMessage(e: unknown): string {
  const err = e as { code?: number; message?: string } | null;
  if (err?.code === 31401 || err?.code === 31208 || err?.code === 31402) {
    return "Micro inaccessible : autorise le micro pour ce site dans le navigateur, puis rappelle.";
  }
  return `Appel impossible${err?.code ? ` (code ${err.code})` : ""}${err?.message ? ` : ${err.message}` : ""}`;
}

export function useDialer(): Dialer {
  const [mode, setMode] = useState<"tel" | "twilio">("tel");
  const [state, setState] = useState<CallState>("idle");
  const [number, setNumber] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tokenRef = useRef<{ value: string; at: number } | null>(null);
  const deviceRef = useRef<Device | null>(null);
  const callRef = useRef<Call | null>(null);
  const attemptRef = useRef(0); // chaque appel / raccrochage invalide les tentatives précédentes encore en cours

  const fetchToken = useCallback(async (fresh = false): Promise<string | null> => {
    const cached = tokenRef.current;
    if (!fresh && cached && Date.now() - cached.at < TOKEN_REUSE_MS) return cached.value;
    try {
      const res = await fetch("/api/twilio/token", { cache: "no-store" });
      if (!res.ok) return null;
      const { token } = (await res.json()) as { token?: string };
      if (!token) return null;
      tokenRef.current = { value: token, at: Date.now() };
      return token;
    } catch {
      return null;
    }
  }, []);

  // Twilio est-il branché ? (jeton signé sur le serveur, sans appel à Twilio) — sinon on reste en mode tel:
  useEffect(() => {
    let cancelled = false;
    fetchToken().then((t) => { if (!cancelled && t) setMode("twilio"); });
    return () => {
      cancelled = true;
      deviceRef.current?.destroy();
      deviceRef.current = null;
    };
  }, [fetchToken]);

  const getDevice = useCallback(async (): Promise<Device> => {
    if (deviceRef.current) return deviceRef.current;
    const token = await fetchToken();
    if (!token) throw new Error("jeton Twilio indisponible");
    const { Device } = await import("@twilio/voice-sdk");
    const device = new Device(token, { closeProtection: "Un appel est en cours. Quitter la page va le couper." });
    device.on("tokenWillExpire", async () => {
      const t = await fetchToken(true);
      if (t) device.updateToken(t);
    });
    deviceRef.current = device;
    return device;
  }, [fetchToken]);

  const call = useCallback((raw: string, prospectId?: string) => {
    const attempt = ++attemptRef.current;
    setNumber(raw);
    setMuted(false);
    setError(null);
    if (mode === "tel") {
      setState("dialing");
      window.location.href = telHref(raw);
      return;
    }
    const to = toE164(raw);
    if (!to) {
      setState("ended");
      setError("Numéro invalide : seuls les numéros du Canada et des États-Unis (+1) peuvent être composés.");
      return;
    }
    const previous = callRef.current;
    callRef.current = null;
    previous?.disconnect();
    setState("dialing");
    void (async () => {
      try {
        const device = await getDevice();
        const c = await device.connect({ params: prospectId ? { To: to, prospectId } : { To: to } });
        if (attempt !== attemptRef.current) { c.disconnect(); return; } // raccroché ou autre appel entre-temps
        callRef.current = c;
        const end = () => {
          if (callRef.current !== c) return;
          callRef.current = null;
          setState("ended");
          setMuted(false);
        };
        c.on("accept", () => { if (callRef.current === c) setState("in-call"); });
        c.on("disconnect", end);
        c.on("cancel", end);
        c.on("reject", end);
        c.on("error", (e) => { if (callRef.current === c) setError(callErrorMessage(e)); end(); });
      } catch (e) {
        if (attempt !== attemptRef.current) return;
        setError(callErrorMessage(e));
        setState("ended");
      }
    })();
  }, [mode, getDevice]);

  const hangup = useCallback(() => {
    attemptRef.current++;
    const c = callRef.current;
    callRef.current = null;
    c?.disconnect();
    setMuted(false);
    setState("ended");
  }, []);

  const toggleMute = useCallback(() => {
    const c = callRef.current;
    if (!c) return;
    c.mute(!c.isMuted());
    setMuted(c.isMuted());
  }, []);

  const sendDigits = useCallback((d: string) => { callRef.current?.sendDigits(d); }, []);

  return { mode, controls: mode === "twilio", state, number, muted, error, call, hangup, toggleMute, sendDigits };
}
