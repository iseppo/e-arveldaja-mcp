// 401 brake, shared per API server.
//
// Every connection to the same server (base URL) feeds one brake, so a burst of
// 401s across several connections — e.g. stale connections all refused at once,
// or an all-401 incident / IP block — trips it, and switching connections does
// not bypass it. No extra request is ever sent: advice is derived from the
// failing request alone (an unauthenticated probe cannot tell a healthy API
// from one that refuses every key — both answer 401, live-verified 2026-11-04).

/** 401 brake: N 401s on one server within the window → refuse locally for the cooldown. */
export const AUTH_BRAKE = Object.freeze({
  threshold: 3,
  windowMs: 60_000,
  cooldownMs: 60_000,
});

export interface AuthBrakeState {
  readonly server: string;
  /** ISO-8601 end of the local cooldown, null when requests may be sent. */
  readonly cooldown_until: string | null;
  /** Distinct connections with a 401 in the current window (or in the window that tripped the cooldown). */
  readonly distinct_connections_401: number;
}

/**
 * 401 brake for one API server, shared by every connection to it.
 *
 * Each connection keeps its own 401 history; a success resets only that
 * connection's history, so a healthy connection cannot erase a stale one's
 * failures. The brake trips when the server has `threshold` 401s within
 * `windowMs`, counted across all connections' histories.
 */
export class AuthBrake {
  private blockedUntil = 0;
  /** Connection label (never a secret) → timestamps of its 401s since its last success. */
  private histories = new Map<string, number[]>();
  /** Distinct connections of the window that tripped the active cooldown. */
  private trippedConnections = 0;

  constructor(readonly server: string) {}

  /** Milliseconds of cooldown left, 0 when requests may be sent. */
  remainingMs(now = Date.now()): number {
    if (this.blockedUntil > now) return this.blockedUntil - now;
    if (this.blockedUntil !== 0) {
      this.blockedUntil = 0;
      this.trippedConnections = 0;
      this.histories.clear();
    }
    return 0;
  }

  /** Distinct connections that got 401 in the window behind the active cooldown. */
  get distinctConnections401(): number {
    return this.trippedConnections;
  }

  recordUnauthorized(connection: string, now = Date.now()): void {
    this.expire(now);
    const history = this.histories.get(connection) ?? [];
    history.push(now);
    this.histories.set(connection, history);
    let total = 0;
    for (const timestamps of this.histories.values()) total += timestamps.length;
    if (total >= AUTH_BRAKE.threshold) {
      this.blockedUntil = now + AUTH_BRAKE.cooldownMs;
      this.trippedConnections = this.histories.size;
      this.histories.clear();
    }
  }

  /** A successful (2xx) answer resets only that connection's 401 history. */
  recordSuccess(connection: string): void {
    this.histories.delete(connection);
  }

  state(now = Date.now()): AuthBrakeState {
    const blocked = this.remainingMs(now) > 0;
    if (!blocked) this.expire(now);
    return {
      server: this.server,
      cooldown_until: blocked ? new Date(this.blockedUntil).toISOString() : null,
      distinct_connections_401: blocked ? this.trippedConnections : this.histories.size,
    };
  }

  /** Drop 401s older than the window, and connections left with none. */
  private expire(now: number): void {
    for (const [connection, timestamps] of this.histories) {
      const recent = timestamps.filter(at => now - at <= AUTH_BRAKE.windowMs);
      if (recent.length > 0) this.histories.set(connection, recent);
      else this.histories.delete(connection);
    }
  }
}

const brakes = new Map<string, AuthBrake>();

function normalizeServer(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** The one brake shared by every connection to `baseUrl`'s server. */
export function authBrakeFor(baseUrl: string): AuthBrake {
  const server = normalizeServer(baseUrl);
  let brake = brakes.get(server);
  if (!brake) {
    brake = new AuthBrake(server);
    brakes.set(server, brake);
  }
  return brake;
}

/** Brakes that are cooling down or hold unexpired 401s (no network). */
export function getAuthBrakeStates(now = Date.now()): AuthBrakeState[] {
  return [...brakes.values()]
    .map(brake => brake.state(now))
    .filter(state => state.cooldown_until !== null || state.distinct_connections_401 > 0);
}

/**
 * 429 cooldown: how long to hold requests back when the server refuses for
 * longer than the client's own retry wait. `defaultMs` applies when it names no
 * usable time but refused every retry too; `maxMs` bounds what it names, so a
 * nonsense value cannot stop the work for days (after it, one request asks again).
 */
export const RATE_LIMIT_COOLDOWN = Object.freeze({
  defaultMs: 60_000,
  maxMs: 15 * 60_000,
});

/** The time before which one API server answers only 429, shared by every connection to it. */
export class RateLimitCooldown {
  /** On the monotonic clock, so that changing the system time cannot lengthen or shorten the wait. */
  private blockedUntil = 0;

  constructor(
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly wallNow: () => number = Date.now,
  ) {}

  /** Milliseconds left, 0 when requests may be sent. */
  remainingMs(): number {
    return Math.max(0, this.blockedUntil - this.monotonicNow());
  }

  /** End of the cooldown as the system clock shows it (epoch ms); only meaningful while `remainingMs` is above 0. */
  get until(): number {
    return this.wallNow() + this.remainingMs();
  }

  /** A later answer can extend the cooldown, never shorten it. */
  block(waitMs: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.monotonicNow() + Math.min(waitMs, RATE_LIMIT_COOLDOWN.maxMs));
  }
}

const rateLimitCooldowns = new Map<string, RateLimitCooldown>();

/** The one 429 cooldown shared by every connection to `baseUrl`'s server. */
export function rateLimitCooldownFor(baseUrl: string): RateLimitCooldown {
  const server = normalizeServer(baseUrl);
  let cooldown = rateLimitCooldowns.get(server);
  if (!cooldown) rateLimitCooldowns.set(server, cooldown = new RateLimitCooldown());
  return cooldown;
}

/**
 * How many requests one API server gets from this process in any minute.
 * Cloudflare in front of it does not publish its limit; it refused everything
 * for five minutes after 212, 238, 270 and 342 requests in 60 s (live,
 * 2026-12-22/23), which fits a limit of about 200 a minute.
 * Up to `freeBurst` requests in the window go out at full speed.
 */
export const REQUEST_PACE = Object.freeze({
  maxPerWindow: 180,
  freeBurst: 90,
  windowMs: 60_000,
});

/**
 * Keeps this process below `REQUEST_PACE` for one API server, shared by every
 * connection to it. Above the free burst the requests left in the window are
 * spread evenly, so the gap it puts between two sends stays below about
 * windowMs / freeBurst (0.67 s); requests waiting at the same time queue behind
 * each other. One long stop could leave a row half written or outlast a lock wait.
 */
export class RequestPace {
  /** Send times of the last window, oldest first, on the monotonic clock. */
  private slots: number[] = [];

  constructor(private readonly monotonicNow: () => number = () => performance.now()) {}

  /** Reserves the next send, at least `minDelayMs` from now, and returns the wait until it. */
  reserve(minDelayMs = 0): number {
    const now = this.monotonicNow();
    const last = this.slots.at(-1);
    const slot = Math.max(now + minDelayMs, last === undefined ? now : last + this.intervalAfter(last));
    this.slots = this.slots.filter(at => slot - at < REQUEST_PACE.windowMs);
    this.slots.push(slot);
    return slot - now;
  }

  /**
   * Waits for the next send. A timer can fire late (a busy computer), so the real time
   * replaces the reserved one: the sends after it keep their distance from what was sent.
   */
  async wait(minDelayMs = 0): Promise<void> {
    const waitMs = this.reserve(minDelayMs);
    const slot = this.slots.at(-1)!;
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    const now = this.monotonicNow();
    if (now <= slot) return;
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
    this.slots.push(now);
    this.slots.sort((a, b) => a - b);
  }

  /** The smallest even spacing after `last` with which no later window goes over the maximum. */
  private intervalAfter(last: number): number {
    const recent = this.slots.filter(at => last - at < REQUEST_PACE.windowMs);
    if (recent.length < REQUEST_PACE.freeBurst) return 0;
    const free = REQUEST_PACE.maxPerWindow - recent.length;
    // The extra millisecond absorbs rounding, which would let one request too many in at the window's edge.
    return 1 + Math.max(...recent.map((at, index) => (at + REQUEST_PACE.windowMs - last) / (free + index + 1)));
  }
}

const requestPaces = new Map<string, RequestPace>();

/** The one request pace shared by every connection to `baseUrl`'s server. */
export function requestPaceFor(baseUrl: string): RequestPace {
  const server = normalizeServer(baseUrl);
  let pace = requestPaces.get(server);
  if (!pace) requestPaces.set(server, pace = new RequestPace());
  return pace;
}

/** Connection fingerprints that got a successful (2xx) authenticated answer in this process. */
const authenticatedConnections = new Set<string>();

export function recordAuthenticatedSuccess(connectionFingerprint: string): void {
  authenticatedConnections.add(connectionFingerprint);
}

/** True once a signed request of this connection succeeded in this process (startup metadata does not count). */
export function hasAuthenticatedSuccess(connectionFingerprint: string): boolean {
  return authenticatedConnections.has(connectionFingerprint);
}

/** Test hook: forget every brake, 429 cooldown and request pace. */
export function resetAuthBrakes(): void {
  brakes.clear();
  rateLimitCooldowns.clear();
  requestPaces.clear();
  authenticatedConnections.clear();
}
