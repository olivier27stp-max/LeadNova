"use client";

// Dialer de la page Appels. Aujourd'hui : mode « tel » (le numéro s'ouvre sur ton téléphone / FaceTime via tel:).
// Quand Twilio sera branché, un mode « twilio » (appel dans le navigateur) remplacera ce hook sans toucher à la fiche :
// mêmes fonctions call / hangup / mute / sendDigits.
import { useCallback, useState } from "react";

export type CallState = "idle" | "dialing" | "in-call" | "ended";

export interface Dialer {
  mode: "tel" | "twilio";
  /** Commandes d'appel (muet, clavier, raccrocher) réellement actives : seulement avec Twilio */
  controls: boolean;
  state: CallState;
  number: string | null;
  muted: boolean;
  call: (number: string) => void;
  hangup: () => void;
  toggleMute: () => void;
  sendDigits: (d: string) => void;
}

export const telHref = (n: string) => `tel:${n.replace(/[^\d+]/g, "")}`;

export function useDialer(): Dialer {
  const [state, setState] = useState<CallState>("idle");
  const [number, setNumber] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);

  const call = useCallback((n: string) => {
    setNumber(n);
    setState("dialing");
    setMuted(false);
    window.location.href = telHref(n);
  }, []);
  const hangup = useCallback(() => setState("ended"), []);
  const toggleMute = useCallback(() => setMuted((m) => !m), []);
  const sendDigits = useCallback(() => {}, []);

  return { mode: "tel", controls: false, state, number, muted, call, hangup, toggleMute, sendDigits };
}
