import { Download } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { Button, TextButton } from "./ui";

const URL = "/api/v1/data/download";
type State = { tone: "started" | "running" | "error"; text: string } | null;

/** Starting the download of everything, and what the page says about it: the browser itself says little, and nothing when it is refused. */
function useDownload() {
  const [state, setState] = useState<State>(null), busy = useRef(false), button = useRef<HTMLButtonElement>(null);
  const start = async (again = false) => {
    if (busy.current) return;
    busy.current = true;
    let hold = 0;
    try {
      const { running } = await api.get<{ running: boolean }>("/data/download/ready");
      if (running && !again) { setState({ tone: "running", text: "Your download is still running. Your browser shows when it is saved." }); return; }
      const a = document.createElement("a");
      a.href = URL; a.download = ""; document.body.append(a); a.click(); a.remove();
      hold = 1000;                                          // a second tap right after the first
      if (again) button.current?.focus();                    // "Start again" goes away
      setState({ tone: "started", text: "Your download has started. It can take a few minutes. Your browser shows when it is saved." });
    } catch (e) { setState({ tone: "error", text: (e as Error).message }); }
    finally { setTimeout(() => { busy.current = false; }, hold); }
  };
  const says = <><p role="status">{state ? <span className={state.tone === "error" ? "text-danger" : ""}>{state.text}</span> : null}</p>
    {state?.tone === "running" ? <TextButton onClick={() => void start(true)}>Start again</TextButton> : null}</>;
  return { start, button, says, on: !!state };
}

/** The row in Settings. */
export function DownloadRow({ children }: { children: ReactNode }) {
  const { start, button, says, on } = useDownload();
  return (
    <li>
      <button ref={button} type="button" onClick={() => void start()} className="group flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-paper/60">
        <span className="min-w-0"><span className="block text-[15px] font-medium">Download everything</span><span className="block text-[13px] text-graphite">{children}</span></span>
        <Download size={18} aria-hidden className="shrink-0 text-graphite group-hover:text-iris" /></button>
      <div className={on ? "px-4 pb-3 pt-2 text-sm" : ""}>{says}</div>
    </li>);
}

/** Before something is deleted. */
export function DownloadFirst() {
  const { start, button, says, on } = useDownload();
  return (
    <div><p>To keep a copy, download it first and check that the file opens.</p>
      <Button ref={button} className="mt-3" onClick={() => void start()}><Download size={16} aria-hidden />Download everything</Button>
      <div className={on ? "mt-2 text-sm" : ""}>{says}</div></div>);
}
