// Structured logs from the hosted server: one JSON object per line on stdout, in the shape Google Cloud Logging (and most log tools)
// understand: severity, message, httpRequest. Never log content: no prompts, memory text, query strings or tokens.
// Opaque user ids only.

export type Severity = "DEBUG" | "INFO" | "WARNING" | "ERROR";

let sink: (line: string) => void = (line) => process.stdout.write(line + "\n");
// Off until the hosted server turns them on: in local mode stdout carries the MCP protocol (stdio) and hook output.
let enabled = false;

/** Called by the hosted server. CF_LOG=off keeps them off; tests stay quiet. */
export function enableLogs() { if (process.env.CF_LOG !== "off" && process.env.VITEST === undefined) enabled = true; }

/** Tests and embedders can capture or silence logs. */
export function setLogSink(fn: ((line: string) => void) | null) { if (fn) { sink = fn; enabled = true; } else enabled = false; }

export function log(severity: Severity, message: string, fields: Record<string, unknown> = {}) {
  if (!enabled) return;
  try { sink(JSON.stringify({ severity, message, time: new Date().toISOString(), ...fields })); } catch { /* logging must never break a request */ }
}

/** An error as fields: its name and message, and the stack for server errors (no request data). */
export function errorFields(e: unknown): Record<string, unknown> {
  if (e instanceof Error) return { error: { name: e.name, message: e.message.slice(0, 500), stack: e.stack?.split("\n").slice(0, 8).join("\n") } };
  return { error: { message: String(e).slice(0, 500) } };
}
