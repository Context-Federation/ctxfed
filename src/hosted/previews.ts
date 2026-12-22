// What bringing things in keeps for a quarter of an hour: the preview a person is looking at, and how to take the last
// import back. One of each per person; a new preview replaces the last one, not the way back.
import { randomBytes } from "node:crypto";
import type { CF } from "../cf.js";

const TTL_S = 15 * 60;
const nowS = () => Math.floor(Date.now() / 1000);

/** Undo for more than this is deleting a library: that isn't one tap. */
export const MAX_UNDO = 5000;
/** What an import made: things in the context with when each was last changed, or chats. */
export type UndoImport = { kind: "undo"; made?: [id: string, updated_at: string][]; chats?: string[]; /** Personal spaces it made, the outer ones first. */ spaces?: string[] };

export const keep = (cf: CF, user: string, payload: { kind: string; [more: string]: unknown }) => {
  const db = cf.store.db, undo = payload.kind === "undo", id = `${undo ? "undo" : "seen"}_${randomBytes(16).toString("base64url")}`;
  db.prepare("DELETE FROM data_imports WHERE expires < ? OR (user = ? AND (substr(id, 1, 5) = 'undo_') = ?)").run(nowS(), user, undo ? 1 : 0);
  db.prepare("INSERT INTO data_imports (id, user, json, expires) VALUES (?, ?, ?, ?)").run(id, user, JSON.stringify(payload), nowS() + TTL_S);
  return id;
};
export const kept = <T>(cf: CF, user: string, id: string): T | undefined => {
  const row = cf.store.db.prepare("SELECT json, expires FROM data_imports WHERE id = ? AND user = ?").get(id, user) as { json: string; expires: number } | undefined;
  return row && row.expires >= nowS() ? JSON.parse(row.json) as T : undefined;
};
/** Whether it was still there: the second tap of a double tap finds nothing. */
export const useUp = (cf: CF, user: string, id: string) => cf.store.db.prepare("DELETE FROM data_imports WHERE id = ? AND user = ?").run(id, user).changes > 0;
