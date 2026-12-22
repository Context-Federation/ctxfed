import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button, Notice } from "./ui";

/** What to send someone who is invited: the space's name and where to sign in, nothing about what is in it. */
export const invitationText = (name: string) => `I've shared ${name} with you on Context Federation. Sign in at ${window.location.origin} with this email address and press Join.`;

/** Copies the invitation, to send it yourself: nothing is emailed. Without access to the clipboard it shows the text instead. */
export function CopyInvitation({ name, to, primary = false, onCopied, about }: { name: string; to?: string; primary?: boolean; onCopied?: () => void; /** The id of words read with the button. */ about?: string }) {
  const [state, setState] = useState<"" | "copied" | "shown">("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(invitationText(name)); setState("copied"); setTimeout(() => setState((s) => (s === "copied" ? "" : s)), 4000); onCopied?.(); }
    catch { setState("shown"); }
  };
  return (
    <div className="min-w-0">
      <Button type="button" variant={primary ? "primary" : "quiet"} onClick={() => void copy()} aria-label={to ? `Copy invitation for ${to}` : undefined} aria-describedby={about}>
        {state === "copied" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}{state === "copied" ? "Copied" : "Copy invitation"}</Button>
      <span role="status" className="sr-only">{state === "copied" ? "Copied. Now paste it in a message to them." : ""}</span>
      {state === "shown" ? <div className="mt-2"><Notice>Copy this and send it: <span className="select-all">{invitationText(name)}</span></Notice></div> : null}
    </div>
  );
}
