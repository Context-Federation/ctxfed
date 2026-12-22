import { Check } from "lucide-react";
import type { ReactNode } from "react";

/** One thing to do on a page, with its button beside it. Done, it says what happened in the same place. */
export function StepRow({ title, note, done = false, children, ...rest }: { title: ReactNode; note?: ReactNode; done?: boolean; children?: ReactNode; "data-step"?: string }) {
  return (
    <div {...rest} data-done={done} className="flex flex-col gap-x-4 gap-y-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 gap-2">{done ? <Check size={18} aria-hidden className="mt-0.5 shrink-0 text-k-status" /> : null}
        <div className="min-w-0"><p className="break-words text-[15px] font-medium">{title}</p>{note ? <p className="break-words text-[13px] text-graphite">{note}</p> : null}</div></div>
      {children ? <div className="flex min-w-0 flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">{children}</div> : null}
    </div>
  );
}
