import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

/** A panel that is in the address, so that Back closes it instead of leaving the page. `close(then)`: what is said or done
 *  once it is gone, when the keyboard is back on the page. */
export function usePanel(name: string) {
  const [params, setParams] = useSearchParams(), navigate = useNavigate(), state = useLocation().state as { panel?: string } | null;
  const value = params.get(name), after = useRef<(() => void) | null>(null), closing = useRef(false);
  useEffect(() => { closing.current = false; if (value) return; const f = after.current; after.current = null; f?.(); }, [value]);
  const open = (v: string) => {
    const p = new URLSearchParams(params); p.set(name, v);
    setParams(p, value ? { replace: true, state } : { state: { panel: name } });
  };
  const close = (then?: () => void) => {
    if (!value) { then?.(); return; }
    if (then) after.current = then;
    if (closing.current) return;
    closing.current = true;
    // Opened from this page: its own step back. Opened by a link: there is nothing of ours to go back to.
    if (state?.panel === name) { navigate(-1); return; }
    const p = new URLSearchParams(params); p.delete(name); setParams(p, { replace: true });
  };
  return { value, open, close };
}
