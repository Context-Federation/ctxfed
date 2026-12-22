import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button, list, Notice } from "./ui";

/** What to send someone who is invited: the names of the spaces, a seat, and where to sign in with which address; nothing about
 *  what is in the spaces. `to` is left out when it is for several people: nobody reads the others' addresses. */
export const invitationText = (names: string[], to?: string, seat = false) => {
  const how = `Sign in at ${window.location.origin} with ${to ?? "the email address I invited"}`;
  return names.length ? `I've shared ${list(names)} with you on Context Federation${seat ? ", and you have a seat on my Team plan" : ""}. ${how} and press Join.`
    : `You have a seat on my Team plan on Context Federation. ${how} and it is yours.`; };

/** Copies the invitation, to send it yourself: nothing is emailed. Without access to the clipboard it shows the text instead. */
export function CopyInvitation({ names, to, seat = false, primary = false, onCopied, about }: { names: string[]; to?: string; seat?: boolean; primary?: boolean; onCopied?: () => void; /** The id of words read with the button. */ about?: string }) {
  const [state, setState] = useState<"" | "copied" | "shown">("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(invitationText(names, to, seat)); setState("copied"); setTimeout(() => setState((s) => (s === "copied" ? "" : s)), 4000); onCopied?.(); }
    catch { setState("shown"); }
  };
  return (
    <div className="min-w-0">
      <Button type="button" variant={primary ? "primary" : "quiet"} onClick={() => void copy()} aria-label={to ? `Copy invitation for ${to}` : undefined} aria-describedby={about}>
        {state === "copied" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}{state === "copied" ? "Copied" : "Copy invitation"}</Button>
      <span role="status" className="sr-only">{state === "copied" ? "Copied. Now paste it in a message to them." : ""}</span>
      {state === "shown" ? <div className="mt-2"><Notice>Copy this and send it: <span className="select-all">{invitationText(names, to, seat)}</span></Notice></div> : null}
    </div>
  );
}
