#!/usr/bin/env node
// Entry point. node:sqlite prints an "experimental" warning on every start, which
// would land in hook output and terminal sessions. Drop that one warning, then load.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  return (emit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

await import("./main.js");
