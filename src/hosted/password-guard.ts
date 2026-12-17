// Per-account limit on failed password attempts (self-hosted password sign-in).
// The per-IP rate limit alone lets an attacker spread guesses over many addresses. This counts failures per user name:
// the first few are free, then each further failure locks that name for a while, doubling up to a cap. The lock is
// always time-limited, so someone guessing can delay the real person by at most `maxLockMs` after they stop, never
// lock them out for good; and the real person can still use an identity provider, if one is configured.
// Unknown user names are counted the same way, so the lock message doesn't reveal which accounts exist.

export interface PasswordGuardOptions {
  /** Failures allowed before the first lock (default 5). */
  freeFailures?: number;
  /** First lock, doubled for each further failure (default 30 s). */
  baseLockMs?: number;
  /** Longest lock (default 15 minutes). */
  maxLockMs?: number;
  /** A name with no failure for this long starts again from zero (default 24 hours). */
  forgetAfterMs?: number;
  /** Names tracked at once; the oldest are dropped first (default 10,000). */
  maxEntries?: number;
  now?: () => number;
}

interface Entry { failures: number; lockedUntil: number; last: number }

export class PasswordGuard {
  private readonly entries = new Map<string, Entry>();
  private readonly o: Required<PasswordGuardOptions>;

  constructor(opts: PasswordGuardOptions = {}) {
    this.o = { freeFailures: 5, baseLockMs: 30_000, maxLockMs: 15 * 60_000, forgetAfterMs: 24 * 3600_000, maxEntries: 10_000, now: Date.now, ...opts };
  }

  private entry(user: string): Entry | undefined {
    const e = this.entries.get(user);
    if (e && this.o.now() - e.last > this.o.forgetAfterMs) { this.entries.delete(user); return undefined; }
    return e;
  }

  /** Milliseconds until this name may try again (0 when it may try now). Checked before the password. */
  retryAfter(user: string): number {
    const e = this.entry(user);
    return e ? Math.max(0, e.lockedUntil - this.o.now()) : 0;
  }

  /** Records a wrong password; returns how long the name is now locked (0 while within the free failures). */
  failure(user: string): number {
    const now = this.o.now();
    const e = this.entry(user) ?? { failures: 0, lockedUntil: 0, last: now };
    e.failures++;
    e.last = now;
    const over = e.failures - this.o.freeFailures;
    if (over > 0) e.lockedUntil = now + Math.min(this.o.maxLockMs, this.o.baseLockMs * 2 ** Math.min(over - 1, 30));
    this.entries.delete(user);
    this.entries.set(user, e);                                     // most recent last, so eviction drops the oldest
    while (this.entries.size > this.o.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return Math.max(0, e.lockedUntil - now);
  }

  /** A correct password clears the count. */
  success(user: string) { this.entries.delete(user); }

  get size() { return this.entries.size; }
}

/** "Try again in 2 minutes." */
export function lockMessage(ms: number): string {
  const s = Math.ceil(ms / 1000);
  const when = s < 60 ? `${s} second${s === 1 ? "" : "s"}` : `${Math.ceil(s / 60)} minute${Math.ceil(s / 60) === 1 ? "" : "s"}`;
  return `Too many failed attempts for this user. Try again in ${when}.`;
}
