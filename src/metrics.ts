// Hourly counters (no content): requests by route, tool calls by tool and client. Cheap upserts into SQLite;
// rows older than 90 days are dropped as new hours start.
import type { DatabaseSync } from "node:sqlite";

export type MetricKind = "http" | "tool" | "client" | "signin" | "signup" | "saving" | "onboarding";

/** Marks a person active today (opaque id only), counting tool calls and web app requests. Kept 365 days. */
let lastActivityPurge = "";
export function active(db: DatabaseSync, user: string, via: "tool" | "web") {
  try {
    const day = new Date().toISOString().slice(0, 10);
    db.prepare(`INSERT INTO activity_daily (day, user, tool_calls, web_requests) VALUES (?, ?, ?, ?)
                ON CONFLICT(day, user) DO UPDATE SET tool_calls = tool_calls + excluded.tool_calls, web_requests = web_requests + excluded.web_requests`)
      .run(day, user, via === "tool" ? 1 : 0, via === "web" ? 1 : 0);
    if (day !== lastActivityPurge) { lastActivityPurge = day; db.prepare("DELETE FROM activity_daily WHERE day < ?").run(new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10)); }
  } catch { /* metrics must never break a request */ }
}

let lastPurge = "";
export function count(db: DatabaseSync, kind: MetricKind, name: string, ms = 0, error = false) {
  try {
    const hour = new Date().toISOString().slice(0, 13) + ":00";
    db.prepare(`INSERT INTO metrics_hourly (hour, kind, name, count, errors, total_ms, max_ms) VALUES (?, ?, ?, 1, ?, ?, ?)
                ON CONFLICT(hour, kind, name) DO UPDATE SET count = count + 1, errors = errors + excluded.errors,
                total_ms = total_ms + excluded.total_ms, max_ms = MAX(max_ms, excluded.max_ms)`).run(hour, kind, name.slice(0, 120), error ? 1 : 0, Math.round(ms), Math.round(ms));
    if (hour !== lastPurge) {
      lastPurge = hour;
      db.prepare("DELETE FROM metrics_hourly WHERE hour < ?").run(new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 13) + ":00");
    }
  } catch { /* metrics must never break a request */ }
}

export interface Health {
  hours: { hour: string; requests: number; errors: number; tools: number; toolErrors: number }[];
  routes: { name: string; count: number; errors: number; avg_ms: number; max_ms: number }[];
  tools: { name: string; count: number; errors: number; avg_ms: number; max_ms: number }[];
  signins: number; signups: number;
}

/** The last `hours` hours: a series for the chart, and the busiest routes and tools. */
export function health(db: DatabaseSync, hours = 48): Health {
  const since = new Date(Date.now() - hours * 3600e3).toISOString().slice(0, 13) + ":00";
  const series = db.prepare(`SELECT hour, SUM(CASE WHEN kind = 'http' THEN count END) AS requests, SUM(CASE WHEN kind = 'http' THEN errors END) AS errors,
    SUM(CASE WHEN kind = 'tool' THEN count END) AS tools, SUM(CASE WHEN kind = 'tool' THEN errors END) AS toolErrors
    FROM metrics_hourly WHERE hour >= ? GROUP BY hour ORDER BY hour`).all(since) as Health["hours"];
  const top = (kind: MetricKind) => (db.prepare(`SELECT name, SUM(count) AS count, SUM(errors) AS errors, ROUND(1.0 * SUM(total_ms) / SUM(count)) AS avg_ms, MAX(max_ms) AS max_ms
    FROM metrics_hourly WHERE kind = ? AND hour >= ? GROUP BY name ORDER BY count DESC LIMIT 15`).all(kind, since)) as Health["routes"];
  const total = (kind: MetricKind) => (db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM metrics_hourly WHERE kind = ? AND hour >= ?").get(kind, since) as { n: number }).n;
  return { hours: series.map((h) => ({ hour: h.hour, requests: h.requests ?? 0, errors: h.errors ?? 0, tools: h.tools ?? 0, toolErrors: h.toolErrors ?? 0 })),
           routes: top("http"), tools: top("tool"), signins: total("signin"), signups: total("signup") };
}
