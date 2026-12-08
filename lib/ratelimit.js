// In-memory token buckets keyed by a string (an address, an account, an agent name).
// Each key may spend `limit` tokens at once and gets them back evenly over `windowMs`
// (so "10 per 5 minutes" allows a burst of 10, then one more every 30 seconds).
// Idle keys are dropped by a timer, and the map never holds more than `maxKeys`.

export class RateLimiter {
  constructor({ limit, windowMs, maxKeys = 50_000, sweepMs = 60_000 }) {
    this.limit = Math.max(1, Math.floor(limit));
    this.windowMs = Math.max(1, windowMs);
    this.rate = this.limit / this.windowMs; // tokens per ms
    this.maxKeys = maxKeys;
    this.buckets = new Map(); // key -> { tokens, t }
    this.timer = setInterval(() => this.sweep(), sweepMs);
    this.timer.unref?.();
  }

  #refill(b, now) {
    b.tokens = Math.min(this.limit, b.tokens + (now - b.t) * this.rate);
    b.t = now;
  }

  // Spends `cost` tokens for `key`. Returns 0 when allowed, otherwise the seconds to wait (nothing is spent).
  take(key, cost = 1, now = Date.now()) {
    let b = this.buckets.get(key);
    if (b) this.#refill(b, now);
    else {
      if (this.buckets.size >= this.maxKeys) this.#evict(now);
      b = { tokens: this.limit, t: now };
      this.buckets.set(key, b);
    }
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return 0;
    }
    return Math.max(1, Math.ceil((cost - b.tokens) / this.rate / 1000));
  }

  // Gives tokens back (e.g. a request that turned out not to count).
  refund(key, cost = 1) {
    const b = this.buckets.get(key);
    if (b) b.tokens = Math.min(this.limit, b.tokens + cost);
  }

  reset(key) {
    this.buckets.delete(key);
  }

  // Drops keys whose bucket is full again: they are no different from a key never seen.
  sweep(now = Date.now()) {
    for (const [k, b] of this.buckets) if (b.tokens + (now - b.t) * this.rate >= this.limit) this.buckets.delete(k);
  }

  #evict(now) {
    this.sweep(now);
    // Still full (a flood of fresh keys): forget the oldest ones. Map keeps insertion order.
    for (const k of this.buckets.keys()) {
      if (this.buckets.size < this.maxKeys * 0.9) break;
      this.buckets.delete(k);
    }
  }

  stop() {
    clearInterval(this.timer);
  }
}

// "10/300" (10 per 300 seconds) or "10/5m" / "30/10s" / "100/1h". Returns null for "0", "off" or garbage.
export function parseLimit(text, fallback) {
  const s = String(text ?? '').trim().toLowerCase();
  if (!s) return parseLimit(fallback);
  if (s === '0' || s === 'off') return null;
  const m = /^(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(s);
  if (!m || Number(m[1]) < 1) return fallback ? parseLimit(fallback) : null;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[3] || 's'];
  const windowMs = Number(m[2]) * unit;
  return windowMs > 0 ? { limit: Number(m[1]), windowMs } : fallback ? parseLimit(fallback) : null;
}
