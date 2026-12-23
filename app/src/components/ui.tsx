import * as AlertDialog from "@radix-ui/react-alert-dialog";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tooltip from "@radix-ui/react-tooltip";
import { Check, Copy, X } from "lucide-react";
import { type Ref, createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { giveBack, useGivesBack } from "./focus";

type Variant = "primary" | "quiet" | "danger" | "plain";
const variants: Record<Variant, string> = {
  primary: "bg-iris text-white hover:bg-iris/90 dark:text-paper",
  quiet: "border border-rule bg-sheet text-ink hover:border-graphite",
  danger: "bg-danger text-white hover:bg-danger/90 dark:text-paper",
  plain: "hover:underline px-0",
};
const Resting = createContext(false);
/** Whether the card this is in rests now (below), for what isn't a Button. */
export const useResting = () => useContext(Resting) || undefined;
const REST_MS = 700;
/**
 * Cards that are answered with one tap. While an answer is on its way, and for a moment after another card took the place
 * (`sig` says which one is there), buttons and boxes in it do nothing: the second tap of a double tap, or one meant for
 * what was there before, never answers something nobody has read. Links keep working.
 */
export function Still({ sig, busy = false, children }: { sig: string; busy?: boolean; children: ReactNode }) {
  const [ready, setReady] = useState<string | null>(null);
  useEffect(() => { const t = setTimeout(() => setReady(sig), REST_MS); return () => clearTimeout(t); }, [sig]);
  const rests = busy || ready !== sig;
  // React sends the clicks of a card's own dialogs through here too.
  return <Resting.Provider value={rests}><div className="contents" onClickCapture={(e) => { if (rests && (e.target as Element).closest("button, label, input")) { e.preventDefault(); e.stopPropagation(); } }}>{children}</div></Resting.Provider>;
}
/** A button that reads like a link, for the smaller choice under the main ones. */
export function TextButton({ className = "", ...p }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" aria-disabled={useResting()} {...p} className={`min-h-11 text-iris underline lg:min-h-9 ${className}`} />;
}
export function Button({ variant = "quiet", className = "", ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; ref?: Ref<HTMLButtonElement> }) {
  return <button aria-disabled={useResting()} {...p} className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-medium sm:min-h-9 disabled:opacity-50 ${variants[variant]} ${className}`} />;
}

/** A panel from the right (bottom on phones) for editing one thing without leaving the list. `footer` stays in view; when it
 *  is very long it scrolls itself, so its button always comes after everything it says. Closing gives the focus back. */
export function Sheet({ open, onOpenChange, title, description, footer, children }: { open: boolean; onOpenChange: (v: boolean) => void; title: string; description?: string; footer?: ReactNode; children: ReactNode }) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40 dark:bg-black/60" />
        <Dialog.Content tabIndex={-1} onCloseAutoFocus={(e) => { e.preventDefault(); giveBack(opener.current); }}
            onOpenAutoFocus={(e) => { const a = document.activeElement; if (a instanceof HTMLElement && a !== document.body && !a.closest("[role=dialog]")) opener.current = a;
              e.preventDefault(); (e.currentTarget as HTMLElement | null)?.focus(); }}
            className="fixed z-50 bg-sheet shadow-xl outline-none flex flex-col
            inset-x-0 bottom-0 max-h-[88dvh] rounded-t-2xl pb-[env(safe-area-inset-bottom)]
            sm:inset-y-0 sm:right-0 sm:left-auto sm:bottom-auto sm:h-full sm:max-h-none sm:w-[440px] sm:rounded-none sm:border-l sm:border-rule">
          <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-3">
            <div>
              <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>
              {description ? <Dialog.Description className="text-sm text-graphite mt-0.5">{description}</Dialog.Description> : <Dialog.Description className="sr-only">{title}</Dialog.Description>}
            </div>
            <Dialog.Close title="Close (Esc)" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-graphite hover:text-ink" aria-label="Close"><X size={18} /></Dialog.Close>
          </div>
          <div className="overflow-y-auto px-6 pb-6">{children}</div>
          {footer ? <div className="max-h-[62dvh] shrink-0 overflow-y-auto border-t border-rule px-6 py-4 sm:mt-auto">{footer}</div> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Opened by a `trigger`, or from elsewhere (a menu that is gone by then) with `open`: closing gives the focus back to `from`. */
type Opened = { trigger: ReactNode; open?: undefined; onOpenChange?: undefined; from?: undefined } | { trigger?: undefined; open: boolean; onOpenChange: (v: boolean) => void; from?: HTMLElement | null };
const backTo = (o: Opened) => (o.trigger ? undefined : (e: Event) => { e.preventDefault(); giveBack(o.from ?? null); });

/** Asks before something that can't be undone, or that gives someone a say (`calm`). The confirm button names the action. */
export function Confirm({ title, body, action, onConfirm, calm = false, ...o }: Opened & { title: string; body: ReactNode; action: string; onConfirm: () => void; calm?: boolean }) {
  return (
    <AlertDialog.Root {...(o.trigger ? {} : { open: o.open, onOpenChange: o.onOpenChange })}>
      {o.trigger ? <AlertDialog.Trigger asChild>{o.trigger}</AlertDialog.Trigger> : null}
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-[60] bg-black/40 dark:bg-black/60" />
        <AlertDialog.Content onCloseAutoFocus={backTo(o as Opened)} className="fixed z-[70] left-1/2 top-1/2 w-[min(92vw,420px)] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-sheet p-6 shadow-xl">
          <AlertDialog.Title className="text-base font-semibold">{title}</AlertDialog.Title>
          <AlertDialog.Description asChild><div className="mt-2 text-sm text-graphite">{body}</div></AlertDialog.Description>
          <div className="mt-5 flex flex-wrap gap-2">
            <AlertDialog.Action asChild><Button variant={calm ? "primary" : "danger"} onClick={onConfirm}>{action}</Button></AlertDialog.Action>
            <AlertDialog.Cancel asChild><Button>Cancel</Button></AlertDialog.Cancel>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function KindMark({ kind, label }: { kind: string; label: string }) {
  return <span className="inline-flex items-center gap-2 text-[13px] font-medium" style={{ color: `var(--color-k-${kind}, var(--color-graphite))` }}>
    <span aria-hidden className="h-2 w-2 rounded-[2px]" style={{ background: "currentColor" }} />{label}</span>;
}

export function Notice({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "error" }) {
  return <div role={tone === "error" ? "alert" : "status"} className={`rounded-md px-4 py-3 text-sm ${tone === "error" ? "bg-danger/10 text-danger" : "bg-iris-soft text-ink"}`}>{children}</div>;
}

/** Something couldn't be loaded: what happened, and Try again where the content would have been. */
export function LoadError({ message, retry, children }: { message: string; retry: () => void; children?: ReactNode }) {
  const box = useGivesBack<HTMLDivElement>();
  return (
    <div ref={box} role="alert" className="rounded-md border border-rule bg-sheet px-4 py-4 text-sm">
      <p>{message}{children}</p>
      <Button className="mt-3" onClick={retry}>Try again</Button>
    </div>
  );
}

/** "1 memory", "3 memories". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** "3 May", with the year when it isn't this one. */
export const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
/** "a", "a and b", "a, b and c". */
export const list = (xs: string[], and = "and") => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${and} ${xs.at(-1)}`);

/** A space the way the person says it: "~" is their Personal space. The same words as the server's Allow page. */
/** The names people typed for their spaces, from /me: the server adds the short name to one that could be mistaken for another. */
const typed = new Map<string, string>();
export const nameSpaces = (spaces: { path: string; name?: string }[]) => { typed.clear(); for (const s of spaces) if (s.name) typed.set(s.path, s.name); };
export const spaceName = (p: string) => (p === "~" ? "Personal" : p.startsWith("~/") ? `Personal, ${p.slice(2)}` : typed.get(p) ?? p);

/** Tooltip for icon-only controls, on hover and keyboard focus. The control keeps its own aria-label. */
export function IconTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip.Provider delayDuration={300}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
        <Tooltip.Portal><Tooltip.Content sideOffset={4} className="z-[80] rounded bg-ink px-2 py-1 text-[12px] text-paper">{label}</Tooltip.Content></Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/** A read-only value with a Copy button: URLs, commands, prompts. */
export function CopyField({ id, value, label, multiline = false }: { id: string; value: string; label: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); },
    () => (document.getElementById(id) as HTMLInputElement | null)?.select());
  // Monospace on wide screens; on phones the normal font, which wraps to far fewer lines.
  const cls = "w-full min-w-0 rounded-md border border-rule bg-paper px-3 py-2 font-sans leading-relaxed text-ink lg:font-mono lg:text-[13px]";
  // Multi-line values (prompts, the settings line) grow to fit their whole text, up to a cap, then scroll.
  const area = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const t = area.current; if (!t) return;
    const fit = () => { t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight + 2, 420)}px`; };
    fit();
    const ro = new ResizeObserver(fit); ro.observe(t);
    return () => ro.disconnect();
  }, [value]);
  return (
    <div className={`mt-2 flex gap-2 ${multiline ? "flex-col" : ""}`}>
      <label htmlFor={id} className="sr-only">{label}</label>
      {multiline ? <textarea ref={area} id={id} readOnly value={value} rows={2} className={`${cls} resize-none overflow-y-auto`} />
        : <input id={id} readOnly value={value} className={cls} onFocus={(e) => e.currentTarget.select()} />}
      <Button type="button" onClick={copy} className={multiline ? "self-start" : "shrink-0"} aria-live="polite">
        {copied ? <><Check size={15} aria-hidden />Copied</> : <><Copy size={15} aria-hidden />Copy</>}</Button>
    </div>
  );
}

/** A page section with a heading and optional description. */
export function Section({ id, title, description, children }: { id?: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={id ? `${id}-h` : undefined} className="mt-10 scroll-mt-6 first:mt-6">
      <h2 id={id ? `${id}-h` : undefined} className="text-[17px] font-semibold">{title}</h2>
      {description ? <div className="mt-1 max-w-[65ch] text-sm text-graphite">{description}</div> : null}
      <div className="mt-3">{children}</div>
    </section>
  );
}

export const inputCls = "w-full rounded-md border border-rule bg-sheet px-3 py-2 min-h-11 sm:min-h-0";

/** For the most destructive actions: the confirm button only works after typing the exact name. */
export function TypedConfirm({ title, body, word, action, onConfirm, ...o }: Opened & { title: string; body: ReactNode; word: string; action: string; onConfirm: () => void }) {
  const [typed, setTyped] = useState("");
  const [tried, setTried] = useState(false);
  const ok = typed.trim() === word;
  return (
    <AlertDialog.Root {...(o.trigger ? {} : { open: o.open })} onOpenChange={(v) => { if (!v) { setTyped(""); setTried(false); } o.onOpenChange?.(v); }}>
      {o.trigger ? <AlertDialog.Trigger asChild>{o.trigger}</AlertDialog.Trigger> : null}
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-[60] bg-black/40 dark:bg-black/60" />
        <AlertDialog.Content onCloseAutoFocus={backTo(o as Opened)} className="fixed z-[70] left-1/2 top-1/2 w-[min(92vw,440px)] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-sheet p-6 shadow-xl">
          <AlertDialog.Title className="text-base font-semibold">{title}</AlertDialog.Title>
          <AlertDialog.Description asChild><div className="mt-2 text-sm text-graphite">{body}</div></AlertDialog.Description>
          <label htmlFor="typed-confirm" className="mt-4 block text-sm font-medium">Type <span className="font-mono">{word}</span> to confirm</label>
          <input id="typed-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" aria-invalid={tried && !ok}
            className={`mt-2 w-full min-h-11 rounded-md border bg-sheet px-3 py-2 sm:min-h-10 ${tried && !ok ? "border-danger" : "border-rule"}`} />
          {tried && !ok ? <p className="mt-1 text-[13px] text-danger">Type {word} exactly.</p> : null}
          <div className="mt-5 flex flex-wrap gap-2">
            <Button variant="danger" onClick={(e) => { if (!ok) { e.preventDefault(); setTried(true); return; } onConfirm(); }} >{action}</Button>
            <AlertDialog.Cancel asChild><Button>Cancel</Button></AlertDialog.Cancel>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
