import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button, list, Notice } from "./ui";

/** What to send someone who is invited: the names of the spaces and where to sign in, nothing about what is in them. Or only a seat. */
export const invitationText = (names: string[]) => names.length ? `I've shared ${list(names)} with you on Context Federation. Sign in at ${window.location.origin} with this email address and press Join.`
  : `I've added you to my Team plan on Context Federation. Sign in at ${window.location.origin} with this email address, and it is yours.`;

/** Copies the invitation, to send it yourself: nothing is emailed. Without access to the clipboard it shows the text instead. */
export function CopyInvitation({ names, to, primary = false, onCopied, about }: { names: string[]; to?: string; primary?: boolean; onCopied?: () => void; /** The id of words read with the button. */ about?: string }) {
  const [state, setState] = useState<"" | "copied" | "shown">("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(invitationText(names)); setState("copied"); setTimeout(() => setState((s) => (s === "copied" ? "" : s)), 4000); onCopied?.(); }
    catch { setState("shown"); }
  };
  return (
    <div className="min-w-0">
      <Button type="button" variant={primary ? "primary" : "quiet"} onClick={() => void copy()} aria-label={to ? `Copy invitation for ${to}` : undefined} aria-describedby={about}>
        {state === "copied" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}{state === "copied" ? "Copied" : "Copy invitation"}</Button>
      <span role="status" className="sr-only">{state === "copied" ? "Copied. Now paste it in a message to them." : ""}</span>
      {state === "shown" ? <div className="mt-2"><Notice>Copy this and send it: <span className="select-all">{invitationText(names)}</span></Notice></div> : null}
    </div>
  );
}
