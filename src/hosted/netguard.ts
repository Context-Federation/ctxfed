// Outbound fetches to URLs chosen by clients (Client ID Metadata Documents) must not reach
// internal addresses (SSRF): loopback, private ranges, link-local (cloud metadata at
// 169.254.169.254), CGNAT, multicast, and their IPv6 equivalents.
// The check runs on the address actually connected to (via the socket's lookup hook),
// so a hostname that resolves differently on a second lookup (DNS rebinding) can't slip through.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
  ["::", 96], ["2002::", 16], ["fec0::", 10],              // IPv4-compatible, 6to4 and old site-local addresses
] as const) blocked.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  if (family === 6 && /^::ffff:/i.test(address)) {
    const v4 = address.slice(7);
    if (isIP(v4) === 4) return !blocked.check(v4, "ipv4");
  }
  return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

export class BlockedAddressError extends Error { override name = "BlockedAddressError"; }

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup that refuses non-public addresses. */
function guardedLookup(hostname: string, options: object, cb: LookupCb) {
  dnsLookup(hostname, { ...options, all: true, order: "ipv4first" }, (err, addresses) => {
    if (err) return cb(err, "");
    // IPv4 first: many hosts (e.g. a cloud VM without IPv6 egress) can't connect over IPv6.
    const list = [...(addresses as LookupAddress[])].sort((a, b) => a.family - b.family);
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (!list.length || bad) return cb(new BlockedAddressError(`${hostname} resolves to a non-public address`), "");
    if ((options as { all?: boolean }).all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

/**
 * GET an https URL as text, refusing non-public destinations, redirects, slow responses and large bodies.
 * Returns undefined on any failure (the caller treats the document as unavailable).
 */
export function guardedGetText(url: string, opts: { timeoutMs?: number; maxBytes?: number; accept?: string } = {}): Promise<{ status: number; text: string } | undefined> {
  const u = new URL(url);
  if (u.protocol !== "https:") return Promise.resolve(undefined);
  if (isIP(u.hostname.replace(/^\[|\]$/g, "")) && !isPublicAddress(u.hostname.replace(/^\[|\]$/g, ""))) return Promise.resolve(undefined);
  const maxBytes = opts.maxBytes ?? 10_000;
  return new Promise((resolve) => {
    // A hard deadline for the whole fetch (the socket timeout alone resets on every chunk).
    const deadline = setTimeout(() => { req.destroy(); resolve(undefined); }, (opts.timeoutMs ?? 5000) * 2);
    const done = (v: { status: number; text: string } | undefined) => { clearTimeout(deadline); resolve(v); };
    const req = request(u, { method: "GET", lookup: guardedLookup as never, headers: { accept: opts.accept ?? "application/json" }, timeout: opts.timeoutMs ?? 5000 }, (res) => {
      if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) { res.resume(); done(undefined); return; } // no redirects
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); done(undefined); return; }
        chunks.push(c);
      });
      res.on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => done(undefined));
    });
    req.on("timeout", () => { req.destroy(); done(undefined); });
    req.on("error", () => done(undefined));
    req.end();
  });
}

/**
 * A fetch for hosts a person chose (a self-hosted CRM's URL, Knowledge Library §6.4): https only, public addresses only
 * (checked on the address connected to), no redirects (a 3xx comes back as it is). The body streams, so callers bound it.
 */
export const guardedFetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
  const u = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  if (u.protocol !== "https:") throw new BlockedAddressError("Only https addresses can be used");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError(`${host} is not a public address`);
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
  const signal = init.signal ?? undefined;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  return new Promise<Response>((resolve, reject) => {
    const req = request(u, { method: init.method ?? "GET", lookup: guardedLookup as never, headers, signal }, (res) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      const status = res.statusCode ?? 0;
      const empty = status === 204 || status === 304 || (init.method ?? "GET") === "HEAD";
      if (empty) res.resume();
      const body = empty ? null : new ReadableStream<Uint8Array>({
        start(c) {
          res.on("data", (b: Buffer) => c.enqueue(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)));
          res.on("end", () => c.close());
          res.on("error", (e) => c.error(e));
        },
        cancel() { res.destroy(); },
      });
      resolve(new Response(body, { status: status < 200 || status > 599 ? 502 : status, headers: out }));
    });
    req.on("error", reject);
    if (typeof init.body === "string") req.write(init.body);
    req.end();
  });
}) as typeof fetch;
