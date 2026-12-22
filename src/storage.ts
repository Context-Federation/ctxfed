// One brake for everything that grows the server's storage: context, skills, documents, sessions, original files and
// uploads. A full disk stops the database, logs and new deployments at the same time, so new data is refused while
// there is still room; reading, exporting and deleting always work. Products add budgets of their own (say, a total
// for free accounts) with CFHooks.beforeStore.
import { existsSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CFError } from "./types.js";

export interface StorageLimits {
  /** Refuse new data while the disk is fuller than this (0 to 1). Unset: no brake. */
  maxDiskUse?: number;
  /** A path on the disk to watch (default: the database's folder). */
  dir?: string;
}

/** Data about to be stored, offered to CFHooks.beforeStore. */
export interface StorageWrite {
  kind: "context" | "skill" | "knowledge" | "library" | "import";
  /** The person it is stored for. */
  user: string;
  /** About how many bytes it adds; 0 when it isn't known yet, before an upload is read. */
  bytes: number;
}

/** How full the disk holding `dir` is (0–1), or undefined if it can't be read. */
export function diskUse(dir: string): number | undefined {
  try { const s = statfsSync(dir); return 1 - s.bavail / s.blocks; } catch { return undefined; }
}

export const DISK_FULL = "The server is nearly full, so nothing new can be saved right now. Everything saved is safe, and reading and deleting still work. Try again later.";
/** The error of the disk brake, rather than a plan's limit. */
export type DiskFullError = CFError & { details: { limit: "server_disk" } };
export const isDiskFull = (e: unknown): e is DiskFullError => e instanceof CFError && e.details?.limit === "server_disk";

/** Throws when the disk is past its limit. */
export function checkDisk(db: DatabaseSync, limits: StorageLimits) {
  if (limits.maxDiskUse === undefined) return;
  const file = limits.dir ? undefined : (db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((d) => d.name === "main")?.file;
  const dir = limits.dir ?? (file ? dirname(file) : ".");
  const use = diskUse(existsSync(dir) ? dir : ".");
  if (use !== undefined && use > limits.maxDiskUse) throw new CFError("limit_exceeded", DISK_FULL, { limit: "server_disk" });
}
